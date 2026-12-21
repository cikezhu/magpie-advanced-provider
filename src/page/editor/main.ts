// 配置页的 Vue 入口（Vue 3 + vue-echarts）。运行时由 src/lib/page-build.ts 打包为 /editor/app.js。
import { createApp, defineComponent } from "vue";
import { h } from "./vnode.ts";
import VChart from "vue-echarts";
import { use } from "echarts/core";
import { LineChart } from "echarts/charts";
import { GridComponent, TooltipComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import App from "./app.ts";

use([LineChart, GridComponent, TooltipComponent, CanvasRenderer]);

const app = createApp(defineComponent({ name: "EditorApp", render: () => h(App) }));
app.component("VChart", VChart);
app.mount("#app");
