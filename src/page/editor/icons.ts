// 自绘图标：内联 SVG（随页面打包，不依赖网络或功能符号字体）。
import { defineComponent, type PropType } from "vue";
import { h } from "./vnode.ts";

export type IconName = "eye" | "eye-off" | "close" | "up" | "down" | "plus" | "grip" | "refresh" | "check";

const paths: Record<IconName, string[]> = {
  "eye": ["M1 8s2.5-5 7-5 7 5 7 5-2.5 5-7 5-7-5-7-5Z", "M8 10.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z"],
  "eye-off": ["M2 2l12 12", "M6.5 6.5a2.1 2.1 0 0 0 3 3", "M4.5 4.7C2.7 6 1.5 8 1.5 8s2.5 5 6.5 5c1.3 0 2.5-.4 3.5-1", "M7 3.1c.3 0 .7-.1 1-.1 4 0 6.5 5 6.5 5s-.7 1.4-1.9 2.7"],
  "close": ["M3 3l10 10", "M13 3L3 13"],
  "up": ["M8 12V4", "M4 8l4-4 4 4"],
  "down": ["M8 4v8", "M4 8l4 4 4-4"],
  "plus": ["M8 3v10", "M3 8h10"],
  "grip": ["M5.5 4.5h.01", "M10.5 4.5h.01", "M5.5 8h.01", "M10.5 8h.01", "M5.5 11.5h.01", "M10.5 11.5h.01"],
  "refresh": ["M13 8a5 5 0 1 1-1.5-3.5", "M13 2v3h-3"],
  "check": ["M3 8.5l3.2 3.2L13 4.5"],
};

export default defineComponent({
  name: "Icon",
  props: { name: { type: String as PropType<IconName>, required: true }, size: { type: Number, default: 16 } },
  setup(props) {
    return () => h("svg", {
      class: `icon icon-${props.name}`, width: props.size, height: props.size, viewBox: "0 0 16 16", fill: "none",
      stroke: "currentColor", "stroke-width": 1.5, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false",
    }, paths[props.name].map((d) => h("path", { d })));
  },
});
