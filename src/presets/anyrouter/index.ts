import { anyRouterCheckin } from "../../lib/anyrouter.js";
import { definePreset } from "../../lib/checkin/sdk.js";

export default definePreset({
  run: ctx => anyRouterCheckin({ cred: ctx.credential, http1Only: ctx.http1Only }, ctx.signal),
});
