// shadcn-vue 的 className 合并工具：clsx 组合条件类名，tailwind-merge 消除冲突类。
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
