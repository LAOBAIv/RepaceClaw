"""技能（Skill）清单、安装、卸载与启停接口。

技能 = 一个包含 SKILL.md（可带 YAML frontmatter）或 skill.json 的目录。
安装来源：
- upload：上传 zip / tar / tar.gz / tgz 压缩包，服务器解压后识别技能根目录；
- git：git clone 仓库到技能目录。

安装后的技能落到 /opt/server/skills/<slug>/，并在 skills 表中登记元数据；
GET 列表同时合并「数据库已登记」与「文件系统扫描发现」两类技能。

接口：
GET    /api/v1/skills            技能列表（合并 DB + 文件系统）
POST   /api/v1/skills/install    安装技能（upload 或 git）
GET    /api/v1/skills/{id}       技能详情（含 SKILL.md 正文）
PATCH  /api/v1/skills/{id}       启用/禁用
DELETE /api/v1/skills/{id}       卸载（删除目录与登记）
"""
import json
import os
import re
import shutil
import tarfile
import tempfile
import zipfile
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile

from .. import acl, db
from ..security import current_principal

router = APIRouter(prefix="/api/v1/skills", tags=["skills"])

APP_ROOT = Path(__file__).resolve().parents[2]
INSTALL_ROOT = Path(os.getenv("SKILLS_INSTALL_DIR") or (APP_ROOT / "skills")).resolve()

VALID_SOURCE = {"upload", "git"}
MAX_UPLOAD_BYTES = 64 * 1024 * 1024


def _slugify(name: str) -> str:
    slug = re.sub(r"[^0-9A-Za-z\u4e00-\u9fff]+", "-", (name or "").strip()).strip("-")
    return slug or "skill"


def _skill_roots() -> list[Path]:
    """返回技能扫描根目录；安装目录始终排在首位。"""
    roots = [INSTALL_ROOT]
    for p in [
        APP_ROOT / "app" / "skills",
        APP_ROOT / ".skills",
        Path("/etc/repacleaw/skills"),
        Path.home() / ".agents" / "skills",
        Path.home() / ".claude" / "skills",
    ]:
        r = Path(p)
        if r.resolve() != INSTALL_ROOT and r not in roots:
            roots.append(r)
    return roots


def _parse_simple_frontmatter(text: str) -> tuple[dict, str]:
    if text.startswith("---"):
        parts = text.split("---", 2)
        if len(parts) == 3:
            front, body = parts[1], parts[2]
            meta: dict = {}
            for line in front.splitlines():
                if ":" not in line:
                    continue
                key, value = line.split(":", 1)
                value = value.strip().strip('"').strip("'")
                if value.startswith("[") and value.endswith("]"):
                    value = [x.strip().strip('"').strip("'") for x in value[1:-1].split(",") if x.strip()]
                meta[key.strip().lower()] = value
            return meta, body
    return {}, text


def _extract_desc(body: str) -> str:
    for block in body.split("\n\n"):
        lines = [ln.strip() for ln in block.splitlines() if ln.strip()]
        lines = [ln for ln in lines if not ln.startswith("#") and not ln.startswith("```")]
        if lines:
            return re.sub(r"\s+", " ", " ".join(lines))[:500]
    return ""


def _parse_skill_dir(path: Path) -> Optional[dict]:
    md_path = path / "SKILL.md"
    json_path = path / "skill.json"
    if not md_path.is_file() and not json_path.is_file():
        return None
    meta: dict = {}
    body = ""
    source_file = ""
    if json_path.is_file():
        try:
            loaded = json.loads(json_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                meta = {str(k).lower(): v for k, v in loaded.items()}
        except Exception:
            meta = {}
        source_file = str(json_path)
    if md_path.is_file():
        try:
            text = md_path.read_text(encoding="utf-8", errors="replace")
        except Exception:
            text = ""
        fm, parsed_body = _parse_simple_frontmatter(text)
        body = parsed_body
        for k, v in fm.items():
            meta.setdefault(k, v)
        if not source_file:
            source_file = str(md_path)
    name = str(meta.get("name") or path.name).strip() or path.name
    desc = meta.get("description") or _extract_desc(body) or ""
    if isinstance(desc, list):
        desc = "; ".join(str(x) for x in desc)
    tags = meta.get("tags") or meta.get("keywords") or []
    if isinstance(tags, str):
        tags = [x.strip() for x in re.split(r"[,;]", tags) if x.strip()]
    elif isinstance(tags, list):
        tags = [str(x).strip() for x in tags if str(x).strip()]
    return {
        "name": name,
        "description": str(desc)[:500],
        "version": str(meta.get("version") or ""),
        "author": str(meta.get("author") or ""),
        "tags": tags,
        "manifest": source_file,
        "enabled": bool(meta.get("enabled", True)),
    }


def _find_skill_root(extract_dir: Path) -> Optional[Path]:
    """在解压目录里找技能根：自身或某层子目录含 SKILL.md / skill.json。"""
    if (extract_dir / "SKILL.md").is_file() or (extract_dir / "skill.json").is_file():
        return extract_dir
    candidates = sorted(
        [p for p in extract_dir.rglob("*") if p.is_dir() and p.name != "__MACOSX"],
        key=lambda p: len(p.relative_to(extract_dir).parts),
    )
    for d in candidates:
        if (d / "SKILL.md").is_file() or (d / "skill.json").is_file():
            return d
    return None


def _safe_extract(file_obj, tmp: Path) -> None:
    """解压 zip/tar 到临时目录，防路径穿越。"""
    name = (file_obj.filename or "").lower()
    if name.endswith((".tar.gz", ".tgz", ".tar")):
        with tarfile.open(fileobj=file_obj.file, mode="r:*") as tf:
            for member in tf.getmembers():
                target = (tmp / member.name).resolve()
                if not str(target).startswith(str(tmp.resolve())):
                    raise HTTPException(400, "压缩包包含非法路径，拒绝解压")
            tf.extractall(tmp)
    elif name.endswith(".zip"):
        with zipfile.ZipFile(file_obj.file) as zf:
            for info in zf.infolist():
                target = (tmp / info.filename).resolve()
                if not str(target).startswith(str(tmp.resolve())):
                    raise HTTPException(400, "压缩包包含非法路径，拒绝解压")
            zf.extractall(tmp)
    else:
        raise HTTPException(400, "仅支持 zip / tar / tar.gz / tgz 格式")


def _install_upload(file: UploadFile, tenant_id: str) -> dict:
    if not file or not file.filename:
        raise HTTPException(400, "缺少上传文件")
    size = 0
    with tempfile.TemporaryDirectory(prefix="skill-upload-") as tmp:
        tmp_path = Path(tmp)
        file.file.seek(0)
        while True:
            chunk = file.file.read(1024 * 1024)
            if not chunk:
                break
            size += len(chunk)
            if size > MAX_UPLOAD_BYTES:
                raise HTTPException(400, "压缩包超过 64MB 限制")
        file.file.seek(0)
        _safe_extract(file, tmp_path)
        root = _find_skill_root(tmp_path)
        if not root:
            raise HTTPException(400, "压缩包内未找到 SKILL.md 或 skill.json，无法识别为技能")
        return _commit_skill(root, "upload", file.filename or "upload", tenant_id)


def _install_git(git_url: str, tenant_id: str) -> dict:
    import subprocess
    if not git_url.strip():
        raise HTTPException(400, "缺少 git_url")
    slug = _slugify(re.sub(r"[^0-9A-Za-z\u4e00-\u9fff]+", "-",
                           Path(git_url.rstrip("/")).name))
    dest = _unique_install_path(slug)
    try:
        proc = subprocess.run(
            ["git", "clone", "--depth", "1", git_url.strip(), str(dest)],
            capture_output=True, text=True, timeout=120,
        )
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(400, f"git clone 超时：{exc}") from exc
    if proc.returncode != 0:
        shutil.rmtree(dest, ignore_errors=True)
        raise HTTPException(400, f"git clone 失败：{(proc.stderr or proc.stdout)[:300]}")
    root = _find_skill_root(dest)
    if not root:
        shutil.rmtree(dest, ignore_errors=True)
        raise HTTPException(400, "仓库内未找到 SKILL.md 或 skill.json，无法识别为技能")
    return _commit_skill(root, "git", git_url.strip(), tenant_id)


def _unique_install_path(slug: str) -> Path:
    base = INSTALL_ROOT / slug
    if not base.exists():
        return base
    n = 2
    while True:
        cand = INSTALL_ROOT / f"{slug}-{n}"
        if not cand.exists():
            return cand
        n += 1


def _commit_skill(root: Path, source: str, source_ref: str, tenant_id: str) -> dict:
    meta = _parse_skill_dir(root)
    if not meta:
        raise HTTPException(400, "无法解析技能元数据")
    slug = _slugify(meta["name"])
    dest = _unique_install_path(slug)
    # 若 root 已在安装根内且就是目标目录，无需搬移
    if root.resolve() != dest.resolve():
        if dest.exists():
            shutil.rmtree(dest, ignore_errors=True)
        shutil.copytree(root, dest)
    skill_id = dest.name
    ts = db.now_iso()
    return db.upsert_skill(
        skill_id=skill_id, tenant_id=tenant_id, name=meta["name"],
        description=meta["description"], version=meta["version"],
        author=meta["author"], tags=json.dumps(meta["tags"], ensure_ascii=False),
        source=source, source_ref=source_ref, install_path=str(dest),
        manifest=meta.get("manifest") or "", enabled=1 if meta["enabled"] else 0,
    )


@router.get("")
async def list_skills(principal: dict = Depends(current_principal)):
    tenant_id = principal.get("tenant_id") or "repaceclaw"
    registered = {s["install_path"]: s for s in db.list_skills(tenant_id)}

    skills_by_path: dict[str, dict] = {}
    seen_ids: set[str] = set()
    sources_checked = []
    for root in _skill_roots():
        exists = root.exists()
        sources_checked.append({"path": str(root), "exists": exists, "is_dir": root.is_dir() if exists else False})
        if not exists or not root.is_dir():
            continue
        candidates = []
        if (root / "SKILL.md").is_file() or (root / "skill.json").is_file():
            candidates.append(root)
        else:
            try:
                for child in sorted(root.iterdir(), key=lambda p: p.name.lower()):
                    if child.is_dir() and not child.name.startswith("."):
                        if (child / "SKILL.md").is_file() or (child / "skill.json").is_file():
                            candidates.append(child)
            except OSError:
                continue
        for cand in candidates:
            resolved = str(cand.resolve())
            parsed = _parse_skill_dir(cand)
            if not parsed:
                continue
            reg = registered.get(resolved) or registered.get(str(cand))
            item = {
                "id": reg["id"] if reg else cand.name,
                "tenant_id": tenant_id,
                "name": parsed["name"],
                "description": parsed["description"],
                "version": parsed["version"],
                "author": parsed["author"],
                "tags": parsed["tags"],
                "path": str(cand),
                "manifest": parsed["manifest"],
                "source": reg["source"] if reg else "filesystem",
                "source_ref": reg.get("source_ref") if reg else None,
                "enabled": bool(reg["enabled"]) if reg else parsed["enabled"],
            }
            base_id = item["id"]
            final_id = base_id
            n = 2
            while final_id in seen_ids:
                final_id = f"{base_id}-{n}"
                n += 1
            item["id"] = final_id
            seen_ids.add(final_id)
            skills_by_path[resolved] = item

    skills = sorted(skills_by_path.values(), key=lambda s: s["name"].lower())
    reason = (f"已读取 {len(skills)} 个技能（已安装 {len(registered)} 个）"
              if skills else "尚未安装任何技能：请在「插件·技能」页上传安装包或填写 Git 仓库安装")
    return {"skills": skills, "items": skills, "total": len(skills),
            "reason": reason, "sources_checked": sources_checked,
            "install_root": str(INSTALL_ROOT)}


@router.post("/install")
async def install_skill(
    source: str = Form("upload"),
    git_url: Optional[str] = Form(None),
    file: Optional[UploadFile] = File(None),
    principal: dict = Depends(current_principal),
):
    if not acl.is_admin(principal):
        raise HTTPException(403, "仅管理员可安装技能")
    if source not in VALID_SOURCE:
        raise HTTPException(400, "source 只能是 upload 或 git")
    tenant_id = principal.get("tenant_id") or "repaceclaw"
    INSTALL_ROOT.mkdir(parents=True, exist_ok=True)
    if source == "git":
        result = _install_git(git_url or "", tenant_id)
    else:
        result = _install_upload(file, tenant_id)
    return {"skill": result, "message": f"技能「{result['name']}」已安装"}


@router.get("/{skill_id}")
async def get_skill(skill_id: str, principal: dict = Depends(current_principal)):
    tenant_id = principal.get("tenant_id") or "repaceclaw"
    reg = db.get_skill(skill_id, tenant_id)
    path = Path(reg["install_path"]) if reg else (INSTALL_ROOT / skill_id)
    parsed = _parse_skill_dir(path)
    if not parsed and not reg:
        raise HTTPException(404, "技能不存在")
    body = ""
    md = path / "SKILL.md"
    if md.is_file():
        try:
            body = md.read_text(encoding="utf-8", errors="replace")
        except Exception:
            body = ""
    return {
        "skill": {
            "id": skill_id,
            "tenant_id": tenant_id,
            "name": (reg or {}).get("name") or parsed["name"],
            "description": (reg or {}).get("description") or parsed["description"],
            "version": (reg or {}).get("version") or parsed["version"],
            "author": (reg or {}).get("author") or parsed["author"],
            "tags": json.loads((reg or {}).get("tags") or "[]") if reg and reg.get("tags") else (parsed.get("tags") or []),
            "source": (reg or {}).get("source") or "filesystem",
            "source_ref": (reg or {}).get("source_ref"),
            "install_path": str(path),
            "manifest": (reg or {}).get("manifest") or parsed.get("manifest"),
            "enabled": bool((reg or {}).get("enabled", 1)),
        },
        "body": body,
    }


@router.patch("/{skill_id}")
async def patch_skill(skill_id: str, body: dict, principal: dict = Depends(current_principal)):
    if not acl.is_admin(principal):
        raise HTTPException(403, "仅管理员可修改技能")
    tenant_id = principal.get("tenant_id") or "repaceclaw"
    enabled = body.get("enabled")
    if enabled is None:
        raise HTTPException(400, "缺少 enabled 字段")
    if not db.get_skill(skill_id, tenant_id):
        raise HTTPException(404, "技能不存在")
    db.update_skill_status(skill_id, tenant_id, 1 if enabled else 0)
    return db.get_skill(skill_id, tenant_id)


@router.delete("/{skill_id}")
async def delete_skill(skill_id: str, principal: dict = Depends(current_principal)):
    if not acl.is_admin(principal):
        raise HTTPException(403, "仅管理员可卸载技能")
    tenant_id = principal.get("tenant_id") or "repaceclaw"
    reg = db.get_skill(skill_id, tenant_id)
    if not reg:
        raise HTTPException(404, "技能不存在")
    p = Path(reg["install_path"])
    if p.is_dir():
        shutil.rmtree(p, ignore_errors=True)
    db.delete_skill(skill_id, tenant_id)
    return {"ok": True, "message": f"技能「{reg['name']}」已卸载"}
