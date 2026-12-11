// 服务器（自建后端）用英文给出的原因，在这里换成界面语言。认不出来的原样显示。
import { t, type MessageKey } from './i18n';

/** 整句对应的。 */
export const EXACT: Record<string, MessageKey> = {
  'A downloaded package was damaged; please try again': 'srv.damaged',
  'The build server is low on disk space; try again later': 'srv.diskLow',
  'The build server does not have the disk space for a root partition of this size right now; choose a smaller one or try again later': 'srv.diskRootfs',
  'The build was stopped because the build server ran low on disk space; try a smaller root partition or fewer image formats, or try again later': 'srv.diskStopped',
  'The firmware does not fit: remove some packages, or increase the root partition size if the device has one': 'srv.tooBig',
  'The image build failed; see the build log': 'srv.imageFailed',
  'The package selection could not be resolved; see the build log': 'srv.selectionFailed',
  'The build timed out': 'srv.timedOut',
  'The build finished but produced no images for this profile': 'srv.noImages',
  'The build server hit an internal error': 'srv.internal',
  'The uploaded file package is no longer available; upload it again': 'srv.filesGone',
  'The uploaded file package has expired; upload it again': 'srv.filesExpired',
  'The build queue is full; try again later': 'srv.queueFull',
  'You already have builds in progress; wait for them to finish': 'srv.busy',
  'Build limit reached; try again later': 'srv.limit',
  'An access token is required to build': 'srv.tokenRequired',
  'Invalid access token': 'srv.tokenInvalid',
  'File packages are disabled on this server': 'srv.filesDisabled',
  'File packages require a valid access token': 'srv.filesNeedToken',
  'This access token does not allow file packages': 'srv.filesNotAllowed',
  'The verification service could not be reached; try again shortly': 'srv.captchaDown',
  'Could not find the requested build; it may have expired': 'srv.notFound',
};

/** 带可变部分的：括号里的内容原样放进译文的 {detail}。 */
const PATTERNS: [RegExp, MessageKey][] = [
  [/^Impossible package selection: (.*)$/s, 'srv.selection'],
  [/^Unsupported profile: (.*)$/s, 'srv.profile'],
  [/^Unsupported version: (.*)$/s, 'srv.version'],
  [/^Unsupported target for (.*)$/s, 'srv.target'],
  [/^Could not prepare ImageBuilder for (.*)$/s, 'srv.prepare'],
  [/^The file package has something other than a directory at (.*)$/s, 'srv.filesShape'],
  [/^Too many packages \(limit (\d+)\)$/s, 'srv.tooMany'],
  [/^Invalid package name: (.*)$/s, 'srv.badPackage'],
  [/^Package (.*) is both requested and removed$/s, 'srv.bothWays'],
];

const FEED_SUFFIX = ' (a package feed failed signature verification)';

export function explainServer(detail: string): string {
  if (detail.endsWith(FEED_SUFFIX)) {
    return t('srv.feedUnverified', { detail: explainServer(detail.slice(0, -FEED_SUFFIX.length)) });
  }
  const key = Object.hasOwn(EXACT, detail) ? EXACT[detail] : undefined;
  if (key) return t(key);
  for (const [pattern, patternKey] of PATTERNS) {
    const match = pattern.exec(detail);
    if (match) return t(patternKey, { detail: match[1] ?? '' });
  }
  return detail;
}
