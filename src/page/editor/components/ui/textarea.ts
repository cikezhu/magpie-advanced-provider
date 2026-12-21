// shadcn-vue（new-york）Textarea 配方；保持原生 textarea 根节点。
import { defineComponent } from "vue";
import { h } from "../../vnode.ts";
import { cn } from "../../lib/utils.ts";

export const textareaClass = [
  "border-input placeholder:text-muted-foreground flex min-h-16 w-full rounded-md border bg-card px-3 py-2 text-sm text-foreground shadow-xs transition-[color,box-shadow] outline-none",
  "disabled:cursor-not-allowed disabled:opacity-50",
  "focus-visible:border-ring focus-visible:ring-ring/35 focus-visible:ring-3",
  "aria-invalid:border-destructive aria-invalid:ring-destructive/20",
].join(" ");

export const Textarea = defineComponent({
  name: "Textarea",
  inheritAttrs: false,
  setup(_, { attrs }) {
    return () => h("textarea", {
      ...attrs,
      "data-slot": "textarea",
      class: cn(textareaClass, attrs.class as string | undefined),
    });
  },
});
