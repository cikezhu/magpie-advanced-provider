// shadcn-vue（new-york）Button 配方，按仓库的无 SFC 构建管线移植为 render 函数。
import { cva, type VariantProps } from "class-variance-authority";
import { Primitive, type PrimitiveProps } from "reka-ui";
import { defineComponent, type PropType } from "vue";
import { h } from "../../vnode.ts";
import { cn } from "../../lib/utils.ts";

export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-[color,background-color,border-color,box-shadow,opacity] disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-3 aria-invalid:ring-destructive/20 aria-invalid:border-destructive",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground shadow-xs hover:bg-primary/90",
        destructive: "bg-destructive text-destructive-foreground shadow-xs hover:bg-destructive/90 focus-visible:ring-destructive/25",
        outline: "border border-input bg-card text-foreground shadow-xs hover:bg-accent hover:text-accent-foreground",
        secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        ghost: "hover:bg-accent hover:text-accent-foreground",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default: "h-9 px-4 py-2 has-[>svg]:px-3",
        xs: "h-6 gap-1 rounded-md px-2 text-xs has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 rounded-md gap-1.5 px-3 has-[>svg]:px-2.5",
        lg: "h-10 rounded-md px-6 has-[>svg]:px-4",
        icon: "size-9",
        "icon-xs": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-8",
        "icon-lg": "size-10",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>["variant"]>;
export type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>["size"]>;

export const Button = defineComponent({
  name: "Button",
  inheritAttrs: false,
  props: {
    variant: { type: String as PropType<ButtonVariant>, default: "default" },
    size: { type: String as PropType<ButtonSize>, default: "default" },
    as: { type: [String, Object] as PropType<PrimitiveProps["as"]>, default: "button" },
    asChild: { type: Boolean, default: false },
    class: { type: String, default: undefined },
    type: { type: String, default: "button" },
    disabled: Boolean,
  },
  setup(props, { slots, attrs }) {
    return () => h(Primitive, {
      as: props.as,
      asChild: props.asChild,
      "data-slot": "button",
      "data-variant": props.variant,
      "data-size": props.size,
      ...attrs,
      type: props.type,
      disabled: props.disabled,
      class: cn(buttonVariants({ variant: props.variant, size: props.size }), props.class, attrs.class as string | undefined),
    }, slots.default?.());
  },
});
