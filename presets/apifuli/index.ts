import { openPanel } from "../../src/lib/checkin/panel.ts";
import { definePanelPreset, type CheckinResult, type JsonObject } from "../../src/lib/checkin/sdk.ts";

const panel = new URL("https://apifuli.com/api/v1/");
const actionHeaders = {
  "x-user-ui-request": "1",
  origin: panel.origin,
  referer: panel.origin + "/",
};

function amount(value: unknown) {
  if (!(typeof value === "number" || typeof value === "string" && value.trim())
    || !Number.isFinite(Number(value)) || Number(value) < 0) return undefined;
  return Number(value);
}

function state(data: JsonObject) {
  return {
    enabled: data.enabled !== false,
    claimed: data.checked_in === true,
    reward: data.reward === undefined ? undefined : amount(data.reward),
    streak: Number.isSafeInteger(data.streak_day) && Number(data.streak_day) >= 0 ? Number(data.streak_day)
      : Number.isSafeInteger(data.consecutive_days) && Number(data.consecutive_days) >= 0 ? Number(data.consecutive_days) : undefined,
    until: typeof data.next_claim_at === "string" && Number.isFinite(Date.parse(data.next_claim_at)) ? data.next_claim_at : undefined,
  };
}

function failure(response: { status: number; reason?: string }, stage: string): CheckinResult {
  if (response.status === 401 || response.status === 403)
    return { outcome: "failed", message: "AI福利站网页会话无效或已过期，请更新对应 API key 的 cred 中的 refresh token" };
  if (/captcha|turnstile/i.test(response.reason ?? ""))
    return { outcome: "captcha", message: "AI福利站要求完成验证，请在网站完成验证后重试" };
  return { outcome: "failed", message: "AI福利站" + stage + "失败，请检查站点状态后重试" };
}

export default definePanelPreset(async (ctx, session) => {
  const call = await openPanel(ctx, session, panel, actionHeaders);
  if (typeof call !== "function") return call;

  const initial = await call("redeem/checkin");
  if (!initial.ok) return failure(initial, "读取签到状态");
  const before = state(initial.data);
  if (before.enabled === false) return { outcome: "inactive", until: before.until, message: "AI福利站当前已暂停签到" };
  if (typeof initial.data.checked_in !== "boolean") return { outcome: "failed", message: "AI福利站签到状态格式异常，未提交签到" };
  if (before.claimed) return { outcome: "done", ...(before.streak === undefined ? {} : { streak: before.streak }), until: before.until, message: "今天已签到" };

  let claim;
  try { claim = await call("redeem/checkin", "POST"); }
  catch (error) {
    if (ctx.signal.aborted) throw error;
  }

  // A failed or interrupted POST can have committed. Read status only; never replay it here.
  let confirmed;
  try { confirmed = await call("redeem/checkin"); }
  catch (error) {
    if (ctx.signal.aborted) throw error;
  }
  if (!confirmed?.ok) return claim && !claim.ok ? failure(claim, "签到") : failure(confirmed ?? { status: 0 }, "确认签到结果");
  const after = state(confirmed.data);
  if (after.claimed) {
    const credit = amount(claim?.ok ? claim.data.reward : undefined) ?? after.reward;
    return { outcome: "claimed", ...(credit === undefined ? {} : { credit }), ...(after.streak === undefined ? {} : { streak: after.streak }),
      until: after.until, message: "签到成功" + (credit === undefined ? "" : "，获得 " + credit + " 额度") };
  }
  if (claim && !claim.ok) return failure(claim, "签到");
  return { outcome: "failed", until: before.until, message: "签到结果未确认；未重复提交，请到 AI福利站核对" };
});
