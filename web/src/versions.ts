// 版本名相关的小工具。

/** 快照版本（如 `25.12-SNAPSHOT`、`SNAPSHOT`）每天重新编译，不是固定的发布。 */
export function isSnapshotVersion(version: string): boolean {
  return /(^|-)SNAPSHOT$/i.test(version);
}
