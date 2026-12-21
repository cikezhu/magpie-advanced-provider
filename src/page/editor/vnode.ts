// 配置页的 h 包装：Vue 的 h 运行时接受任意多个子节点参数（children 变长），但类型声明只写 3 个参数；
// 这里补上变长子节点的签名，避免逐个文件断言。
import { h as vueH, type VNode as VueVNode, type VNodeChild } from "vue";

type Props = Record<string, unknown> | null;
export function h(type: unknown, props?: Props | VNodeChild, ...children: VNodeChild[]): VueVNode {
  if (children.length) return (vueH as (...args: unknown[]) => VueVNode)(type, props, ...children);
  return vueH(type as never, props as never);
}
