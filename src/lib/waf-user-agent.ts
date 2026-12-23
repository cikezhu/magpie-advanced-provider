import UserAgent, { type Filter } from "user-agents";

const WAF_BROWSER_FILTER: Filter = [
  { deviceCategory: "desktop", platform: "Win32" },
  /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.\d+\.\d+\.\d+ Safari\/537\.36$/,
];

let wafBrowserAgents: UserAgent | undefined;

export function createWafBrowserUserAgent() {
  wafBrowserAgents ??= new UserAgent(WAF_BROWSER_FILTER);
  return wafBrowserAgents.random().toString();
}

export function wafBrowserChromeVersion(userAgent: string) {
  return /(?:Chrome|Chromium)\/(\d+(?:\.\d+){0,3})/.exec(userAgent)?.[1] ?? "159.0.0.0";
}

export function wafBrowserChromeMajor(userAgent: string) {
  return wafBrowserChromeVersion(userAgent).split(".")[0];
}
