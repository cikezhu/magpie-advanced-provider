import { createClient } from "wafer-ts";

const ORIGIN = "https://anyrouter.top";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const ACW_KEY = "3000176000856006061501533003690027800375";
const ACW_ORDER = [
  15, 35, 29, 24, 33, 16, 1, 38, 10, 9, 19, 31, 40, 27, 22, 23, 25, 13, 6, 11,
  39, 18, 20, 8, 14, 21, 32, 26, 2, 30, 7, 4, 17, 5, 3, 28, 34, 37, 12, 36,
];
type Failure = { outcome: "failed" | "captcha" | "inactive" | "ineligible"; message: string; responseContent?: string };
const fail = (message: string, outcome: Failure["outcome"] = "failed"): Failure => ({ outcome, message: `AnyRouter：${message}` });

function signedCookie(html: string) {
  const arg1 = html.match(/\barg1\s*[:=]\s*(['"])([a-f0-9]{40})\1/i)?.[2];
  if (!arg1) return;
  const value = ACW_ORDER.map((position, i) =>
    (parseInt(arg1[position - 1], 16) ^ parseInt(ACW_KEY[i], 16)).toString(16)).join("");
  return `acw_sc__v2=${value}`;
}

export async function anyRouterHeaders(options: RequestInit, includeResponse = false): Promise<Headers | Failure> {
  options.signal?.throwIfAborted();
  const client = createClient({
    transport: (input, init) => fetch(new URL(input), { ...options, ...init, signal: options.signal, cache: "no-store" }),
    // Inspect the original homepage before the site's credential gate; its cookie
    // is explicitly forwarded below instead of replaying and hiding the challenge.
    solveChallenges: false,
    retries: 0,
  });
  try {
    const home = await client.fetch(ORIGIN, {
      signal: options.signal, method: "GET", redirect: "error", headers: {
        "user-agent": USER_AGENT,
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "en-US,en;q=0.9",
      },
    });
    const content = await home.text();
    const cookie = signedCookie(content);
    if (!cookie) {
      const result = home.ok || home.status === 403 ? fail("站点要求额外验证", "captcha") : fail(`读取站点首页失败（HTTP ${home.status}）`);
      return includeResponse ? { ...result, responseContent: content } : result;
    }
    return new Headers({ accept: "application/json", "user-agent": USER_AGENT, origin: ORIGIN, referer: `${ORIGIN}/`, cookie });
  } finally {
    await client.close();
  }
}
