import { useEffect, useRef, useState } from "react";
import { api as sharedApi } from "./api";
import {
  formatComposerBytes,
  isBuiltinWecomPlugin,
  type ComposerAttachmentsApi,
  type ComposerFile,
  type ComposerPlugin,
  type ComposerSkill
} from "./composerAttachments";

function CheckSvg() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 12.5l4.5 4.5L19 7" />
    </svg>
  );
}

function SearchSvg() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4 4" />
    </svg>
  );
}

function ActionPlusSvg() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function ActionSlidersSvg() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </svg>
  );
}

function ActionArrowSvg() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M7 17L17 7M9 7h8v8" />
    </svg>
  );
}

const ICON_PALETTE = [
  { bg: "#EEF2FF", fg: "#4F46E5" },
  { bg: "#ECFDF5", fg: "#047857" },
  { bg: "#FFF7ED", fg: "#C2410C" },
  { bg: "#FDF2F8", fg: "#BE185D" },
  { bg: "#F0F9FF", fg: "#0369A1" },
  { bg: "#F5F3FF", fg: "#6D28D9" },
  { bg: "#FEFCE8", fg: "#A16207" },
  { bg: "#F0FDF4", fg: "#15803D" }
];

function hashText(text: string): number {
  let hash = 0;
  for (const ch of text) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  return hash;
}

function iconPalette(name: string) {
  return ICON_PALETTE[hashText(name) % ICON_PALETTE.length];
}

/** 输入区功能条入口图标：技能 / 插件 / 文件 */
export function ComposerEntryIcon({ kind }: { kind: "skill" | "plugin" | "file" }) {
  return (
    <svg
      className="chip-ico"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {kind === "skill" ? (
        <path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3z" />
      ) : kind === "plugin" ? (
        <>
          <path d="M9 3v4M15 3v4" />
          <path d="M7 7h10v4a5 5 0 0 1-10 0V7z" />
          <path d="M12 16v5" />
        </>
      ) : (
        <>
          <path d="M7 3h7l4 4v14H7z" />
          <path d="M14 3v4h4M10 12h4M10 16h4" />
        </>
      )}
    </svg>
  );
}

function EntryIcon({
  name,
  variant,
  small = false
}: {
  name: string;
  variant: "skill" | "plugin" | "mcp";
  small?: boolean;
}) {
  const palette = iconPalette(name);
  return (
    <span
      className={`ce-ico ce-ico-${variant}${small ? " ce-ico-sm" : ""}`}
      style={{ background: palette.bg, color: palette.fg }}
      aria-hidden="true"
    >
      <svg
        className="ce-ico-svg"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {variant === "skill" ? (
          <path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3z" />
        ) : variant === "plugin" ? (
          <>
            <path d="M9 3v4M15 3v4" />
            <path d="M7 7h10v4a5 5 0 0 1-10 0V7z" />
            <path d="M12 16v5" />
          </>
        ) : (
          <>
            <rect x="4" y="4" width="16" height="6" rx="2" />
            <rect x="4" y="14" width="16" height="6" rx="2" />
            <path d="M8 7h.01M8 17h.01" />
          </>
        )}
      </svg>
    </span>
  );
}

function fileExt(title: string): string {
  const idx = title.lastIndexOf(".");
  return idx >= 0 ? title.slice(idx + 1).toLowerCase() : "";
}

function isImageFile(file: ComposerFile): boolean {
  if (file.mime.toLowerCase().startsWith("image/")) return true;
  return ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "heic"].includes(
    fileExt(file.title)
  );
}

function fileTypeInfo(file: ComposerFile): { label: string; bg: string; fg: string } {
  const mime = file.mime.toLowerCase();
  const ext = fileExt(file.title);
  if (isImageFile(file)) return { label: "IMG", bg: "#EEF2FF", fg: "#4F46E5" };
  if (ext === "pdf" || mime.includes("pdf")) return { label: "PDF", bg: "#FEF2F2", fg: "#DC2626" };
  if (["doc", "docx"].includes(ext) || mime.includes("word")) {
    return { label: "DOC", bg: "#EFF6FF", fg: "#2563EB" };
  }
  if (["xls", "xlsx", "csv"].includes(ext) || mime.includes("sheet") || mime.includes("excel")) {
    return { label: "XLS", bg: "#ECFDF5", fg: "#059669" };
  }
  if (
    ["ppt", "pptx"].includes(ext) ||
    mime.includes("presentation") ||
    mime.includes("powerpoint")
  ) {
    return { label: "PPT", bg: "#FFF7ED", fg: "#EA580C" };
  }
  if (["zip", "rar", "7z", "gz", "tar"].includes(ext)) {
    return { label: "ZIP", bg: "#F5F3FF", fg: "#7C3AED" };
  }
  if (["txt", "md", "json", "jsonl", "log", "yaml", "yml", "xml"].includes(ext)) {
    return { label: (ext || "txt").slice(0, 4).toUpperCase(), bg: "#F8FAFC", fg: "#475569" };
  }
  return { label: (ext || "file").slice(0, 4).toUpperCase(), bg: "#F4F4F6", fg: "#6B6B73" };
}

function FileTypeIcon({ file, small = false }: { file: ComposerFile; small?: boolean }) {
  const info = fileTypeInfo(file);
  return (
    <span
      className={`ce-ico ce-fileico${small ? " ce-ico-sm" : ""}`}
      style={{ background: info.bg, color: info.fg }}
      aria-hidden="true"
    >
      <svg
        className="ce-ico-svg"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {isImageFile(file) ? (
          <>
            <rect x="3" y="5" width="18" height="14" rx="2" />
            <circle cx="8.5" cy="10" r="1.5" />
            <path d="M21 16l-5-5-9 8" />
          </>
        ) : (
          <>
            <path d="M7 3h7l4 4v14H7z" />
            <path d="M14 3v4h4M10 12h4M10 16h4" />
          </>
        )}
      </svg>
    </span>
  );
}

function useImageObjectUrl(file: ComposerFile, enabled: boolean): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) {
      setUrl(null);
      return;
    }
    let alive = true;
    let objectUrl = "";
    setUrl(null);
    sharedApi
      .downloadDataObject(file.id)
      .then(({ blob }) => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (alive) setUrl(null);
      });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [enabled, file.id, file.mime, file.title]);
  return url;
}

/** 图片文件在标签里用鉴权下载后的 objectURL 显示缩略图，失败或非图片回退文件图标 */
function FileTagIcon({ file }: { file: ComposerFile }) {
  const image = isImageFile(file);
  const url = useImageObjectUrl(file, image);
  if (image && url) {
    return (
      <img
        className="ctag-thumb"
        src={url}
        alt={file.title}
        data-testid="composer-tag-thumb"
      />
    );
  }
  return <FileTypeIcon file={file} small />;
}

/** 文件列表行图标：图片用鉴权缩略图（沿用列表图标容器尺寸），其余用类型图标 */
export function FileRowIcon({ file }: { file: ComposerFile }) {
  const image = isImageFile(file);
  const url = useImageObjectUrl(file, image);
  if (image && url) {
    return <img className="ce-ico ce-filethumb" src={url} alt="" aria-hidden="true" />;
  }
  return <FileTypeIcon file={file} />;
}

function formatFileTime(raw: string): string {
  if (!raw) return "";
  const date = new Date(raw.includes("T") ? raw : raw.replace(" ", "T"));
  if (Number.isNaN(date.getTime())) return raw.slice(0, 16);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

function matchesQuery(query: string, ...values: Array<string | null | undefined>): boolean {
  if (!query) return true;
  return values.some((value) => (value ?? "").toLowerCase().includes(query));
}

function PanelSearch({
  value,
  onChange,
  placeholder,
  testId
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  testId: string;
}) {
  return (
    <div className="ce-searchbar">
      <div className="ce-searchbox">
        <span className="ce-search-ico">
          <SearchSvg />
        </span>
        <input
          type="text"
          className="ce-search"
          data-testid={testId}
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
        />
        {value && (
          <button
            type="button"
            className="ce-search-clear"
            data-testid={`${testId}-clear`}
            aria-label="清除搜索"
            onClick={() => onChange("")}
          >
            ×
          </button>
        )}
      </div>
    </div>
  );
}

function SearchEmpty({ text, onClear }: { text: string; onClear: () => void }) {
  return (
    <div className="ce-state ce-empty ce-search-empty">
      <div className="ce-empty-title">{text}</div>
      <button type="button" className="ce-retry" onClick={onClear}>
        清除搜索
      </button>
    </div>
  );
}

/** 输入框内部独立一行：已选技能 / 插件 / 文件，统一 pill：图标或缩略图 + 名称 + × */
export function ComposerTags({ a }: { a: ComposerAttachmentsApi }) {
  if (!a.hasAny) return null;
  return (
    <div className="composer-tags" data-testid="composer-tags">
      {a.selectedSkills.map((skill) => (
        <span
          key={`skill-${skill.id}`}
          className="ctag ctag-skill"
          data-testid="composer-tag-skill"
          data-id={skill.id}
          data-name={skill.name}
          title={`技能 · ${skill.name}`}
        >
          <EntryIcon name={skill.name} variant="skill" small />
          <span className="ctag-text">{skill.name}</span>
          <button
            type="button"
            className="ctag-x"
            aria-label={`移除技能 ${skill.name}`}
            title="移除"
            onClick={() => a.toggleSkill(skill)}
          >
            ×
          </button>
        </span>
      ))}
      {a.selectedPlugins.map((plugin) => {
        const builtin = isBuiltinWecomPlugin(plugin);
        const connected = builtin
          ? Boolean(a.wecomStatus?.connected ?? plugin.connected ?? false)
          : false;
        const account = builtin ? a.wecomStatus?.account?.display_name || "" : "";
        return (
          <span
            key={`plugin-${plugin.id}`}
            className={`ctag ctag-plugin${builtin ? " ctag-wecom" : ""}`}
            data-testid="composer-tag-plugin"
            data-id={plugin.id}
            data-name={plugin.name}
            data-built-in={builtin ? "1" : "0"}
            data-wecom-connected={builtin ? (connected ? "1" : "0") : undefined}
            title={`插件 · ${plugin.name}${builtin ? ` · ${connected ? "已连接" : "未连接"}` : ""}`}
          >
            <EntryIcon
              name={plugin.name}
              variant={plugin.kind === "mcp" ? "mcp" : "plugin"}
              small
            />
            <span className="ctag-text">{plugin.name}</span>
            {builtin && (
              <span
                className={`ctag-status${connected ? " on" : ""}`}
                data-testid="wecom-pill-status"
                title={connected && account ? `账号：${account}` : undefined}
              >
                {connected ? "已连接" : "未连接"}
              </span>
            )}
            <button
              type="button"
              className="ctag-x"
              aria-label={`移除插件 ${plugin.name}`}
              title="移除"
              onClick={() => a.togglePlugin(plugin)}
            >
              ×
            </button>
          </span>
        );
      })}
      {a.sessionFiles.map((file) => (
        <span
          key={`sfile-${file.id}`}
          className="ctag ctag-file ctag-session-file"
          data-testid="session-file-tag"
          data-id={file.id}
          data-title={file.title}
          title={`本会话文件 · ${file.title}`}
        >
          <FileTagIcon file={file} />
          <span className="ctag-text">{file.title}</span>
          <button
            type="button"
            className="ctag-x"
            data-testid="session-file-tag-remove"
            aria-label={`从本会话移除文件 ${file.title}`}
            title="从本会话移除"
            onClick={() => void a.removeSessionFile(file.id)}
          >
            ×
          </button>
        </span>
      ))}
      {a.selectedFiles.map((file) => (
        <span
          key={`file-${file.id}`}
          className="ctag ctag-file"
          data-testid="composer-tag-file"
          data-id={file.id}
          data-title={file.title}
          data-session-id={file.session_id ?? ""}
          title={`引用文件 · ${file.title}`}
        >
          <FileTagIcon file={file} />
          <span className="ctag-text">{file.title}</span>
          <button
            type="button"
            className="ctag-x"
            aria-label={`移除文件 ${file.title}`}
            title="移除"
            onClick={() => a.toggleFile(file)}
          >
            ×
          </button>
        </span>
      ))}
    </div>
  );
}

export function SkillsPanel({
  a,
  active = true
}: {
  a: ComposerAttachmentsApi;
  active?: boolean;
}) {
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (active) setQuery("");
  }, [active]);

  const q = query.trim().toLowerCase();
  const filtered = a.skills.filter((skill) =>
    matchesQuery(q, skill.name, skill.description)
  );
  const byId = new Map(a.skills.map((skill) => [skill.id, skill]));
  const recent = a.recentSkills
    .map((item) => byId.get(item.id))
    .filter((item): item is ComposerSkill => Boolean(item))
    .filter((skill) => matchesQuery(q, skill.name, skill.description))
    .slice(0, 5);

  const renderSkillRow = (skill: ComposerSkill, group: "recent" | "all") => {
    const selected = a.selectedSkills.some((x) => x.id === skill.id);
    return (
      <button
        type="button"
        key={`${group}-${skill.id}`}
        className={`ce-row${selected ? " sel" : ""}`}
        data-testid="composer-skill-row"
        data-group={group}
        data-skill-id={skill.id}
        data-skill-name={skill.name}
        aria-pressed={selected}
        onClick={() => a.toggleSkill(skill)}
      >
        <EntryIcon name={skill.name} variant="skill" />
        <span className="ce-line">
          <b className="ce-name">{skill.name}</b>
          <i className="ce-desc">{skill.description || "暂无描述"}</i>
        </span>
        <span className="ce-tick">{selected && <CheckSvg />}</span>
      </button>
    );
  };

  return (
    <div className="ce-card ce-card-skills" data-testid="composer-panel-skills">
      <div className="ce-body" data-testid="composer-skills-body">
        {a.skillsLoading && a.skills.length === 0 ? (
          <div className="ce-state" data-testid="skills-loading">
            读取中…
          </div>
        ) : a.skillsError ? (
          <div className="ce-state ce-error" data-testid="skills-error">
            <div>技能读取失败：{a.skillsError}</div>
            <button type="button" className="ce-retry" onClick={() => void a.loadSkills()}>
              重试
            </button>
          </div>
        ) : a.skills.length === 0 ? (
          <div className="ce-state ce-empty" data-testid="skills-empty">
            <div>{a.skillReason ? `暂无可用技能：${a.skillReason}` : "暂无可用技能"}</div>
            {a.skillSources.length > 0 && (
              <div className="ce-sub">已检查来源：{a.skillSources.join("、")}</div>
            )}
            <button
              type="button"
              className="ce-retry"
              data-testid="skills-retry"
              onClick={() => void a.loadSkills()}
            >
              重试
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div data-testid="skills-search-empty">
            <SearchEmpty text={`没有找到匹配「${query.trim()}」的技能`} onClear={() => setQuery("")} />
          </div>
        ) : (
          <>
            <div className="ce-group-title" data-testid="skills-group-recent">
              常用 ({recent.length})
            </div>
            {recent.length > 0 ? (
              recent.map((skill) => renderSkillRow(skill, "recent"))
            ) : (
              <div className="ce-group-empty">选中过的技能会出现在这里（最多 5 条）</div>
            )}
            <div className="ce-group-title" data-testid="skills-group-all">
              全部技能 ({filtered.length})
            </div>
            {filtered.map((skill) => renderSkillRow(skill, "all"))}
          </>
        )}
      </div>
      <div className="ce-footer">
        <span className="ce-selcount" data-testid="skills-selected-count">
          已选 {a.selectedSkills.length} 项
        </span>
        <button
          type="button"
          className="ce-foot-btn"
          data-testid="skills-clear-selected"
          disabled={a.selectedSkills.length === 0}
          onClick={a.clearSkills}
        >
          清空所选
        </button>
      </div>
      <PanelSearch
        value={query}
        onChange={setQuery}
        placeholder="搜索技能名称或描述"
        testId="composer-search-skills"
      />
    </div>
  );
}

function pluginStatusLabel(status: ComposerPlugin["status"]): string {
  return status === "enabled" ? "已启用" : "未启用";
}

export function PluginsPanel({
  a,
  active = true,
  onOpenPlugins,
  onOpenWecomConnect
}: {
  a: ComposerAttachmentsApi;
  active?: boolean;
  onOpenPlugins?: () => void;
  onOpenWecomConnect?: () => void;
}) {
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (active) setQuery("");
  }, [active]);

  const q = query.trim().toLowerCase();
  const filtered = a.connectors.filter((plugin) =>
    matchesQuery(q, plugin.name, plugin.desc, plugin.kind)
  );

  return (
    <div className="ce-card ce-card-plugins" data-testid="composer-panel-plugins">
      <div className="ce-body" data-testid="composer-plugins-body">
        {a.connectorActionError && (
          <div className="ce-inline ce-error" data-testid="plugins-action-error">
            {a.connectorActionError}
          </div>
        )}
        {a.wecomNotice && (
          <div className="ce-wecom-inline-note" data-testid="wecom-inline-notice">
            {a.wecomNotice}
          </div>
        )}
        {a.connectorsLoading && a.connectors.length === 0 ? (
          <div className="ce-state" data-testid="plugins-loading">
            读取中…
          </div>
        ) : a.connectorsError ? (
          <div className="ce-state ce-error" data-testid="plugins-error">
            <div>插件读取失败：{a.connectorsError}</div>
            <button type="button" className="ce-retry" onClick={() => void a.loadConnectors()}>
              重试
            </button>
          </div>
        ) : a.connectors.length === 0 ? (
          <div className="ce-state ce-empty" data-testid="plugins-empty">
            暂无可用插件
          </div>
        ) : filtered.length === 0 ? (
          <div data-testid="plugins-search-empty">
            <SearchEmpty text={`没有找到匹配「${query.trim()}」的插件`} onClear={() => setQuery("")} />
          </div>
        ) : (
          filtered.map((plugin) => {
            const selected = a.selectedPlugins.some((x) => x.id === plugin.id);
            const enabling = a.enablingId === plugin.id;
            if (isBuiltinWecomPlugin(plugin)) {
              const connected = Boolean(a.wecomStatus?.connected ?? plugin.connected ?? false);
              const account = a.wecomStatus?.account?.display_name || "";
              const statusText = connected
                ? account
                  ? `已连接 · ${account}`
                  : "已连接"
                : "连接企业微信";
              return (
                <div
                  key={plugin.id}
                  className={`ce-row ce-row-builtin${selected ? " sel" : ""}`}
                  data-testid="composer-plugin-row"
                  data-plugin-id={plugin.id}
                  data-plugin-name={plugin.name}
                  data-plugin-kind={plugin.kind}
                  data-plugin-status={plugin.status}
                  data-built-in="1"
                  data-plugin-id-alias={plugin.plugin_id || "wecom"}
                  data-wecom-connected={connected ? "1" : "0"}
                  data-connected={connected ? "1" : "0"}
                  data-connection-status={a.wecomStatus?.connection_status ?? plugin.connection_status ?? (connected ? "connected" : "disconnected")}
                  aria-pressed={selected}
                  role="group"
                  aria-label={`企业微信插件${selected ? "，已选择" : ""}`}
                >
                  <button
                    type="button"
                    className="ce-builtin-main"
                    data-testid="wecom-row-select"
                    aria-pressed={selected}
                    title={connected ? `已连接${account ? `：${account}` : ""}` : "未连接企业微信"}
                    onClick={() => void a.togglePlugin(plugin)}
                  >
                    <EntryIcon name={plugin.name} variant="plugin" />
                    <span className="ce-line">
                      <b className="ce-name">
                        {plugin.name}
                        <span className="ce-badge">内置</span>
                      </b>
                      <i className="ce-desc">{plugin.desc || "连接并授权个人企业微信账号"}</i>
                    </span>
                    <span className="ce-tick">{selected && <CheckSvg />}</span>
                  </button>
                  <button
                    type="button"
                    className={`ce-wecom-entry-btn${connected ? " on" : ""}`}
                    data-testid="wecom-connect-open"
                    aria-label={connected ? "查看企业微信连接状态" : "连接企业微信"}
                    title={connected ? `账号：${account || "已授权账号"}` : "打开企业微信连接弹窗"}
                    onClick={() => onOpenWecomConnect?.()}
                    disabled={!onOpenWecomConnect}
                  >
                    <span className={`ce-statusdot${connected ? " on" : ""}`} aria-hidden="true" />
                    <span data-testid="composer-plugin-status">{statusText}</span>
                  </button>
                </div>
              );
            }
            return (
              <button
                type="button"
                key={plugin.id}
                className={`ce-row${selected ? " sel" : ""}`}
                data-testid="composer-plugin-row"
                data-plugin-id={plugin.id}
                data-plugin-name={plugin.name}
                data-plugin-kind={plugin.kind}
                data-plugin-status={plugin.status}
                aria-pressed={selected}
                disabled={a.enablingId != null}
                onClick={() => void a.togglePlugin(plugin)}
              >
                <EntryIcon
                  name={plugin.name}
                  variant={plugin.kind === "mcp" ? "mcp" : "plugin"}
                />
                <span className="ce-line">
                  <b className="ce-name">
                    {plugin.name}
                    {plugin.kind === "mcp" && <span className="ce-badge">MCP</span>}
                  </b>
                  <i className="ce-desc">{plugin.desc || "暂无描述"}</i>
                </span>
                <span
                  className={`ce-status${plugin.status === "enabled" ? " on" : ""}`}
                  data-testid="composer-plugin-status"
                >
                  <span className="ce-statusdot" aria-hidden="true" />
                  {enabling ? "启用中…" : pluginStatusLabel(plugin.status)}
                </span>
                <span className="ce-tick">{selected && <CheckSvg />}</span>
              </button>
            );
          })
        )}
      </div>
      <div className="ce-footer ce-footer-col ce-actions">
        <button
          type="button"
          className="ce-actionrow"
          data-testid="composer-plugin-add"
          disabled={!onOpenPlugins}
          onClick={onOpenPlugins}
        >
          <span className="ce-actionico" aria-hidden="true"><ActionPlusSvg /></span>
          <span className="ce-actiontext">添加插件</span>
          <span className="ce-actionarrow" aria-hidden="true"><ActionArrowSvg /></span>
        </button>
        <button
          type="button"
          className="ce-actionrow"
          data-testid="composer-plugin-manage"
          disabled={!onOpenPlugins}
          onClick={onOpenPlugins}
        >
          <span className="ce-actionico" aria-hidden="true"><ActionSlidersSvg /></span>
          <span className="ce-actiontext">管理插件</span>
          <span className="ce-actionarrow" aria-hidden="true"><ActionArrowSvg /></span>
        </button>
      </div>
      <PanelSearch
        value={query}
        onChange={setQuery}
        placeholder="搜索插件名称或描述"
        testId="composer-search-plugins"
      />
    </div>
  );
}

export function FilesPanel({
  a,
  active = true
}: {
  a: ComposerAttachmentsApi;
  active?: boolean;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  useEffect(() => {
    if (active) {
      setQuery("");
      setLocalError(null);
    }
  }, [active]);

  const q = query.trim().toLowerCase();
  const sessionSorted = [...a.sessionFiles].sort((x, y) => {
    const tx = Date.parse((x.bound_at || x.updated_at || x.created_at || "").replace(" ", "T")) || 0;
    const ty = Date.parse((y.bound_at || y.updated_at || y.created_at || "").replace(" ", "T")) || 0;
    return ty - tx;
  });
  const matched = sessionSorted.filter((file) =>
    matchesQuery(q, file.title, file.filename, file.mime)
  );
  // 新口径：只显示当前会话最近 10 条（按最近排序），更早的到「查看文件」管理
  const sessionShown = matched.slice(0, 10);

  return (
    <div className="ce-card ce-card-files ce-card-files-recent" data-testid="composer-panel-files">
      <div className="ce-body" data-testid="composer-files-body">
        {/* 只来自当前会话 GET /api/v1/sessions/{id}/files；不展示任何非本会话文件 */}
        <div className="ce-group-title" data-testid="session-files-group-title">
          本会话文件 ({a.sessionFiles.length})
        </div>
        <div className="ce-sub ce-recent-note" data-testid="session-files-limit-note">
          仅显示最近 10 条；点击引用到输入框，更多文件请在「查看文件」中管理
        </div>
        {!a.sessionId ? (
          <div className="ce-state ce-empty" data-testid="session-files-no-session">
            尚未创建会话；上传文件时会先创建会话并绑定到本会话。
          </div>
        ) : a.sessionFilesLoading && a.sessionFiles.length === 0 ? (
          <div className="ce-state" data-testid="session-files-loading">
            读取本会话文件…
          </div>
        ) : a.sessionFilesError ? (
          <div className="ce-state ce-error" data-testid="session-files-error">
            <div>本会话文件读取失败：{a.sessionFilesError}</div>
            <button type="button" className="ce-retry" onClick={() => void a.loadSessionFiles()}>
              重试
            </button>
          </div>
        ) : a.sessionFiles.length === 0 ? (
          <div className="ce-state ce-empty" data-testid="session-files-empty">
            本会话暂无文件；可点上方「上传文件」上传并自动绑定到本会话
          </div>
        ) : sessionShown.length === 0 ? (
          <div className="ce-state ce-empty" data-testid="session-files-search-empty">
            本会话文件中没有匹配项
          </div>
        ) : (
          sessionShown.map((file) => {
            const selected = a.selectedFiles.some((x) => x.id === file.id);
            const meta = [
              file.size_bytes != null ? formatComposerBytes(file.size_bytes) : "大小未知",
              formatFileTime(file.bound_at || file.updated_at || file.created_at)
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <button
                type="button"
                key={file.id}
                className={`ce-row ce-srow sfp-recent-row${selected ? " sel" : ""}`}
                data-testid="session-file-row"
                data-file-id={file.id}
                data-file-title={file.title}
                data-session-id={a.sessionId}
                data-selected={selected ? "1" : "0"}
                aria-pressed={selected}
                onClick={() => a.toggleFile(file)}
              >
                <FileRowIcon file={file} />
                <span className="ce-line">
                  <b className="ce-filetitle">{file.title}</b>
                  <i className="ce-filemeta">{meta}</i>
                </span>
                <span className="ce-tick">{selected && <CheckSvg />}</span>
              </button>
            );
          })
        )}
      </div>
      <div className="ce-footer ce-footer-col ce-actions ce-files-actions">
        <input
          ref={fileRef}
          type="file"
          className="ce-file-input"
          style={{ display: "none" }}
          data-testid="composer-file-input"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void a.uploadFile(file);
          }}
        />
        <div className="ce-uploadrow">
          <button
            type="button"
            className="ce-actionrow"
            data-testid="composer-upload-btn"
            aria-label="上传文件"
            disabled={a.uploading}
            onClick={() => fileRef.current?.click()}
          >
            <span className="ce-actionico" aria-hidden="true">＋</span>
            <span className="ce-actiontext">{a.uploading ? "上传中…" : "上传文件"}</span>
            <span className="ce-actionarrow" aria-hidden="true">↗</span>
          </button>
        </div>
        {a.uploadMessage && (
          <span className="ce-msg" data-testid="composer-upload-msg">
            {a.uploadMessage}
          </span>
        )}
        {a.uploadError && (
          <div
            className="ce-inline ce-error ce-upload-error"
            data-testid="composer-upload-error"
          >
            {a.uploadError}
          </div>
        )}
        {localError && (
          <div className="ce-inline ce-error" data-testid="file-action-error">
            {localError}
          </div>
        )}
      </div>
      <PanelSearch
        value={query}
        onChange={setQuery}
        placeholder="搜索本会话文件"
        testId="composer-search-files"
      />
    </div>
  );
}
