const callback = 'https://antigravity.google/oauth-callback';
const unsafe = /[\p{Cc}\u2028\u2029]/u;

function single(url: URL, name: string) {
  const values = url.searchParams.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}
export function agyLoginLink(line: string): string | null {
  const link = line.trim();
  if (
    link.length > 16384 ||
    !/^https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?/.test(link) ||
    /[\s#\\]/.test(link) ||
    unsafe.test(link)
  )
    return null;
  const url = new URL(link);
  const state = single(url, 'state');
  return single(url, 'response_type') === 'code' &&
    single(url, 'redirect_uri') === callback &&
    state &&
    state.length <= 512 &&
    !/\s/.test(state) &&
    !unsafe.test(state)
    ? link
    : null;
}

export function agyLoginAnswer(pasted: string): string | null {
  if (pasted.length > 16384 || unsafe.test(pasted)) return null;
  const answer = pasted.trim();
  if (!answer || /\s/.test(answer)) return null;
  if (!answer.startsWith(callback + '?'))
    return /^[a-zA-Z0-9_./~+-]+$/.test(answer) && !answer.startsWith('//') ? answer : null;
  if (/[\\#]/.test(answer)) return null;
  const code = single(new URL(answer), 'code');
  return code && !/\s/.test(code) && !unsafe.test(code) ? answer : null;
}
