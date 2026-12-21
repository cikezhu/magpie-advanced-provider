// shadcn-vue（new-york）Input 配方；保持原生 input 根节点，供表单与无障碍标签直接定位。
import { defineComponent } from "vue";
import { h } from "../../vnode.ts";
import { cn } from "../../lib/utils.ts";

export const inputClass = [
  "file:text-foreground placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground",
  "border-input h-9 w-full min-w-0 rounded-md border bg-card px-3 py-1 text-sm text-foreground shadow-xs transition-[color,box-shadow] outline-none",
  "file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium",
  "disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
  "focus-visible:border-ring focus-visible:ring-ring/35 focus-visible:ring-3",
  "aria-invalid:border-destructive aria-invalid:ring-destructive/20",
].join(" ");

export const Input = defineComponent({
  name: "Input",
  inheritAttrs: false,
  setup(_, { attrs }) {
    return () => h("input", {
      ...attrs,
      "data-slot": "input",
      class: cn(inputClass, attrs.class as string | undefined),
    });
  },
});
