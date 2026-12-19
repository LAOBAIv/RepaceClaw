import { useState } from "react";
import { normalizeAvatarUrl } from "../lib/avatar";

interface Props {
  name: string;
  avatarUrl?: string | null;
  className?: string;
  /** 每次权威资料同步/外部头像事件递增，用于重置失败态并允许同 URL 重新加载（不永久缓存失败） */
  syncKey?: number;
}

/**
 * 头像展示：有合法 URL 时渲染图片，无图或图片加载失败都回退到账号首字。
 * 失败态绑定到“当前 src + syncKey”：URL 变化或新一轮同步到达时立即重置，不会永久停留在首字。
 */
export default function AvatarImage({ name, avatarUrl, className = "avatar-img", syncKey = 0 }: Props) {
  const src = normalizeAvatarUrl(avatarUrl);
  const [failedFor, setFailedFor] = useState("");
  const failed = Boolean(src) && failedFor === `${syncKey}|${src}`;

  if (!src || failed) {
    return <>{name.slice(0, 1).toUpperCase() || "?"}</>;
  }

  return (
    <img
      className={className}
      src={src}
      alt=""
      draggable={false}
      onError={() => setFailedFor(`${syncKey}|${src}`)}
    />
  );
}