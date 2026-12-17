// 可信代码示例。相对模块路径以插件根目录为基准，不是启动 Magpie 的目录。
// 请按站点实际接口与认证方式修改；这个安全占位示例不会发起网络请求。
export default async function checkin(ctx) {
  // const response = await ctx.fetch("/api/user/checkin", {
  //   method: "POST",
  //   headers: { authorization: `Bearer ${ctx.credential}` }, // 使用当前 API key 账号绑定的 cred；不使用推理 key。
  //   // 仅当站点确实接受推理 API key 时才改为 headers: ctx.headers。
  // });
  // if (!response.ok) return { outcome: "failed", message: "站点签到请求失败" };
  // const body = await response.json();
  // 按站点返回字段判断 claimed / done / inactive / ineligible / captcha / failed。
  // cfsolve 纯请求求解（无需浏览器或独立服务；将 checkin.timeoutMs 设为大于求解耗时，例如 60000）：
  // const { token, method } = await ctx.solver.turnstile({ url: "https://example.com/login", sitekey: "0x4AAAAAAA" });
  // const bundle = await ctx.solver.cfClearance({ url: "https://protected.example/" });
  // const cookie = bundle.cookie;
  // 不要原样返回上游错误正文或打印密钥、cookie 等敏感信息。
  return { outcome: "inactive", message: "请按站点实际接口实现签到" };
}
