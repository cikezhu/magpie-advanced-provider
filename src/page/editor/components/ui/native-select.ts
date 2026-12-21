// shadcn 风格原生 Select：保持原生 select 的键盘、表单和测试兼容性，外观对齐 shadcn-vue。
import { defineComponent } from "vue";
import { h } from "../../vnode.ts";
import { cn } from "../../lib/utils.ts";

export const NativeSelect = defineComponent({
  name: "NativeSelect",
  inheritAttrs: false,
  setup(_, { attrs, slots }) {
    return () => h("select", {
      ...attrs,
      "data-slot": "select",
      class: cn("ui-select", attrs.class as string | undefined),
    }, slots.default?.());
  },
});
