// shadcn-vue（new-york）Badge 配方（render 函数版本）。
import { cva, type VariantProps } from "class-variance-authority";
import { Primitive } from "reka-ui";
import { defineComponent, type PropType } from "vue";
import { h } from "../../vnode.ts";
import { cn } from "../../lib/utils.ts";

export const badgeVariants = cva(
  "inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium transition-[color,box-shadow] [&>svg]:pointer-events-none [&>svg]:size-3 focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-3 outline-none",
  {
    variants: {
      variant: {
        default: "border-transparent bg-primary text-primary-foreground",
        secondary: "border-transparent bg-secondary text-secondary-foreground",
        destructive: "border-transparent bg-destructive text-destructive-foreground",
        outline: "border-border bg-card text-foreground",
        success: "border-transparent bg-success-soft text-success",
        warning: "border-transparent bg-warning-soft text-warning",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

export type BadgeVariant = NonNullable<VariantProps<typeof badgeVariants>["variant"]>;

export const Badge = defineComponent({
  name: "Badge",
  inheritAttrs: false,
  props: {
    variant: { type: String as PropType<BadgeVariant>, default: "default" },
    as: { type: [String, Object] as PropType<string | object>, default: "span" },
    asChild: { type: Boolean, default: false },
    class: { type: String, default: undefined },
  },
  setup(props, { slots, attrs }) {
    return () => h(Primitive, {
      as: props.as,
      asChild: props.asChild,
      "data-slot": "badge",
      ...attrs,
      class: cn(badgeVariants({ variant: props.variant }), props.class, attrs.class as string | undefined),
    }, slots.default?.());
  },
});
