/** Service policy is independent of file tools and of the built-in code interpreter. */
export function commandRestriction(available: boolean | undefined): string | null {
  if (available === true) return null;
  return available === false
    ? '当前主机缺少 macOS 命令沙箱，无法运行 Shell 命令或启动后台进程。'
    : '暂未确认主机的命令沙箱是否可用。';
}
