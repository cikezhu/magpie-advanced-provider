// shadcn-vue（new-york）Alert 配方，使用语义色 token。
import { cva, type VariantProps } from "class-variance-authority";
import { defineComponent, type PropType } from "vue";
import { h } from "../../vnode.ts";
import { cn } from "../../lib/utils.ts";

export const alertVariants = cva(
  "relative grid w-full grid-cols-[0_1fr] items-start gap-y-0.5 rounded-lg border px-4 py-3 text-sm has-[>svg]:grid-cols-[calc(var(--spacing)*4)_1fr] has-[>svg]:gap-x-3 [&>svg]:size-4 [&>svg]:translate-y-0.5 [&>svg]:text-current",
  {
    variants: {
      variant: {
        default: "bg-card text-card-foreground",
        destructive: "border-destructive/30 bg-destructive/5 text-destructive *:data-[slot=alert-description]:text-destructive/90",
        warning: "border-warning/30 bg-warning-soft text-warning *:data-[slot=alert-description]:text-warning/90",
        success: "border-success/30 bg-success-soft text-success *:data-[slot=alert-description]:text-success/90",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

export type AlertVariant = NonNullable<VariantProps<typeof alertVariants>["variant"]>;

export const Alert = defineComponent({
  name: "Alert",
  inheritAttrs: false,
  props: {
    variant: { type: String as PropType<AlertVariant>, default: "default" },
    class: { type: String, default: undefined },
  },
  setup(props, { slots, attrs }) {
    return () => h("div", {
      "data-slot": "alert",
      role: "alert",
      ...attrs,
      class: cn(alertVariants({ variant: props.variant }), props.class, attrs.class as string | undefined),
    }, slots.default?.());
  },
});

export const AlertTitle = defineComponent({
  name: "AlertTitle",
  inheritAttrs: false,
  props: { class: { type: String, default: undefined } },
  setup(props, { slots, attrs }) {
    return () => h("div", {
      "data-slot": "alert-title",
      ...attrs,
      class: cn("col-start-2 min-h-4 font-medium tracking-tight", props.class, attrs.class as string | undefined),
    }, slots.default?.());
  },
});

export const AlertDescription = defineComponent({
  name: "AlertDescription",
  inheritAttrs: false,
  props: { class: { type: String, default: undefined } },
  setup(props, { slots, attrs }) {
    return () => h("div", {
      "data-slot": "alert-description",
      ...attrs,
      class: cn("text-muted-foreground col-start-2 text-sm leading-relaxed", props.class, attrs.class as string | undefined),
    }, slots.default?.());
  },
});
