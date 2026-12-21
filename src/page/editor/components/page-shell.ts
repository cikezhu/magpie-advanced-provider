// 页面头部与空状态：各视图复用的轻量版式组件。
import { defineComponent, type PropType, type VNode } from "vue";
import { h } from "../vnode.ts";

export const PageHead = defineComponent({
  name: "PageHead",
  props: {
    title: { type: String, required: true },
    intro: { type: String, default: "" },
    actions: { type: Array as PropType<(VNode | null | undefined | false)[]>, default: () => [] },
  },
  setup(props) {
    return () => h("div", { class: "page-head" },
      h("div", { class: "page-head-copy" },
        h("h2", {}, props.title),
        props.intro ? h("p", { class: "intro" }, props.intro) : null),
      props.actions.length ? h("div", { class: "actions" }, props.actions.filter(Boolean) as VNode[]) : null);
  },
});

export const EmptyState = defineComponent({
  name: "EmptyState",
  props: {
    title: { type: String, required: true },
    hint: { type: String, default: "" },
    icon: { type: Object as PropType<VNode>, default: undefined },
  },
  setup(props) {
    return () => h("div", { class: "empty-state" },
      props.icon ? h("div", { class: "empty-state-icon" }, props.icon) : null,
      h("h3", {}, props.title),
      props.hint ? h("p", { class: "hint" }, props.hint) : null);
  },
});
