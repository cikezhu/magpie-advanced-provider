// 路由管理：接管路由开关、供应商优先级拖动与公开模型声明覆盖。
globalThis.AutocompactRoutes = function (deps: PageRoutesDeps): PageRoutes {
  const { L, h, fill, window, touch, showStatus, renderMain } = deps;
  const { isObj, clone } = L;
  function takeoverObject(create = false) {
    if (!create) return isObj(deps.state.options.global) && isObj(deps.state.options.global.takeoverRouting) ? deps.state.options.global.takeoverRouting : undefined;
    deps.state.options.global ??= {};
    if (!isObj(deps.state.options.global.takeoverRouting)) deps.state.options.global.takeoverRouting = {};
    return deps.state.options.global.takeoverRouting;
  }

  function renderRoutes() {
    const takeover = takeoverObject() ?? {};
    const takeoverError = h("span", { class: "error-text", role: "alert" });
    deps.setSlots(new Map([["takeoverRouting", takeoverError]]));
    const providers = isObj(deps.state.options.providers) ? deps.state.options.providers : {};
    const enabledIds = Object.entries(providers).filter(([, cfg]) => isObj(cfg) && cfg.enabled !== false).map(([id]) => id);
    const disabledIds = Object.entries(providers).filter(([, cfg]) => isObj(cfg) && cfg.enabled === false).map(([id]) => id);
    const order = L.effectiveRouteOrder(takeover.order, enabledIds);
    const derived = L.takeoverDerived(deps.state.options);
    for (const [alias, info] of Object.entries(deps.discoveredCatalog())) {
      const entry = derived[alias] ?? (derived[alias] = { providers: [], protocols: [] });
      for (const id of info.providers) if (enabledIds.includes(id) && !entry.providers.includes(id)) entry.providers.push(id);
      for (const protocol of info.protocols) if (!entry.protocols.includes(protocol)) entry.protocols.push(protocol);
    }
    const announcement = h("p", { class: "hint", role: "status", "aria-live": "polite" });

    const saveOrder = (next: string[], message: string) => {
      takeoverObject(true).order = next;
      announcement.textContent = message;
      renderMain();
      deps.touch();
    };
    const moveRoute = (from: number, to: number) => {
      if (to < 0 || to >= order.length || from === to) return;
      const next = [...order];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      saveOrder(next, `${moved} 已移至优先级 ${to + 1}`);
    };

    let drag: { id: string; from: number; pointerId: number; row: HTMLElement } | undefined;
    const clearDrag = () => {
      if (!drag) return;
      drag.row.classList.remove("dragging");
      for (const row of deps.main.querySelectorAll(".route-row.drag-over")) row.classList.remove("drag-over");
      window.removeEventListener("pointermove", onDragMove);
      window.removeEventListener("pointerup", onDragEnd);
      window.removeEventListener("pointercancel", onDragCancel);
      drag = undefined;
    };
    const onDragMove = (event: PointerEvent) => {
      if (!drag) return;
      for (const row of deps.main.querySelectorAll(".route-row.drag-over")) row.classList.remove("drag-over");
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".route-row");
      if (target instanceof HTMLElement && target.dataset.route && target.dataset.route !== drag.id) target.classList.add("drag-over");
    };
    const onDragEnd = (event: PointerEvent) => {
      if (!drag) return;
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".route-row");
      const from = drag.from, targetId = target instanceof HTMLElement ? target.dataset.route : undefined;
      clearDrag();
      if (targetId) moveRoute(from, order.indexOf(targetId));
    };
    const onDragCancel = () => clearDrag();

    const rows = order.map((id, index) => {
      const cfg = providers[id] ?? {};
      const models = Object.entries(derived).filter(([, entry]) => entry.providers.includes(id)).map(([alias]) => alias);
      const shared = models.filter((alias) => (derived[alias]?.providers.length ?? 0) > 1);
      const handle = h("button", { type: "button", class: "icon route-handle", title: `拖动调整 ${id} 的优先级`, "aria-label": `拖动调整 ${id} 的优先级`, onpointerdown(event) {
        const pointer = event as unknown as PointerEvent;
        pointer.preventDefault();
        (event.currentTarget as HTMLElement).setPointerCapture(pointer.pointerId);
        const row = (event.currentTarget as HTMLElement).closest(".route-row") as HTMLElement;
        drag = { id, from: index, pointerId: pointer.pointerId, row };
        row.classList.add("dragging");
        window.addEventListener("pointermove", onDragMove);
        window.addEventListener("pointerup", onDragEnd);
        window.addEventListener("pointercancel", onDragCancel);
      }, onkeydown(event) {
        const key = event as unknown as KeyboardEvent;
        if (key.key === "ArrowUp") { key.preventDefault(); moveRoute(index, index - 1); }
        if (key.key === "ArrowDown") { key.preventDefault(); moveRoute(index, index + 1); }
      } }, "⠿");
      const row = h("div", { class: "route-row", "data-route": id },
        h("span", { class: "route-rank" }, String(index + 1)),
        handle,
        h("div", { class: "route-info" },
          h("strong", {}, `${isObj(cfg) && typeof cfg.name === "string" && cfg.name ? cfg.name : id}`, h("span", { class: "hint" }, ` · ${id}`)),
          h("p", { class: "hint" }, `协议 ${typeof cfg.protocol === "string" ? cfg.protocol : "responses"} · 公开模型 ${models.length ? models.join("、") : "暂无"}${shared.length ? ` · 重叠：${shared.join("、")}` : ""}`)),
        h("div", { class: "route-actions" },
          h("button", { type: "button", class: "icon", title: "提高优先级", "aria-label": `提高 ${id} 的优先级`, disabled: index === 0, onclick: () => moveRoute(index, index - 1) }, "↑"),
          h("button", { type: "button", class: "icon", title: "降低优先级", "aria-label": `降低 ${id} 的优先级`, disabled: index === order.length - 1, onclick: () => moveRoute(index, index + 1) }, "↓")));
      return row;
    });

    const providerMeta = isObj(takeover.provider) ? takeover.provider : {};
    const setProviderMeta = (value: string | undefined) => {
      const target = takeoverObject(true);
      const provider = isObj(target.provider) ? target.provider : (target.provider = {});
      if (value === undefined) delete provider.name; else provider.name = value;
      if (!Object.keys(provider).length) delete target.provider;
      deps.touch();
    };
    const metadata = isObj(takeover.metadata) ? takeover.metadata : {};
    const aliases = [...new Set([...Object.keys(derived), ...Object.keys(metadata)])].sort();
    const writeMeta = (alias: string, key: string, value: unknown) => {
      const target = takeoverObject(true);
      const bucket = isObj(target.metadata) ? target.metadata : (target.metadata = {});
      const entry = isObj(bucket[alias]) ? bucket[alias] : (bucket[alias] = {});
      if (value === undefined) delete entry[key]; else entry[key] = value;
      deps.touch();
    };
    const readMeta = (alias: string, key: string) => isObj(metadata[alias]) ? metadata[alias][key] : undefined;
    const resetMeta = (alias: string) => {
      const target = takeoverObject(true);
      if (isObj(target.metadata)) {
        delete target.metadata[alias];
        if (!Object.keys(target.metadata).length) delete target.metadata;
      }
      renderMain(); deps.touch();
    };
    const boolControl = (alias: string, key: string, label: string) => {
      const value = readMeta(alias, key);
      const select = h("select", { "aria-label": `${alias} ${label}`, onchange(e) {
        writeMeta(alias, key, e.target.value === "" ? undefined : e.target.value === "true");
      } },
        h("option", { value: "", selected: value === undefined }, "推导"),
        h("option", { value: "true", selected: value === true }, "是"),
        h("option", { value: "false", selected: value === false }, "否"));
      return h("label", { class: "inline" }, label, select);
    };
    const numberControl = (alias: string, key: string, label: string, path: "limit" | "cost") => {
      const parent = readMeta(alias, path);
      const value = isObj(parent) ? parent[key] : undefined;
      return h("label", { class: "inline" }, label, h("input", { type: "number", min: 0, step: "any", value: typeof value === "number" ? value : "", placeholder: "推导", "aria-label": `${alias} ${label}`, oninput(e) {
        const raw = e.target.value.trim();
        const previous = isObj(readMeta(alias, path)) ? clone(readMeta(alias, path)) : {};
        if (raw === "") delete previous[key]; else previous[key] = Number(raw);
        writeMeta(alias, path, Object.keys(previous).length ? previous : undefined);
      } }));
    };
    const listControl = (alias: string, key: "input" | "output", label: string) => {
      const parent = readMeta(alias, "modalities");
      const value = isObj(parent) && Array.isArray(parent[key]) ? parent[key].join(", ") : "";
      return h("label", { class: "inline" }, label, h("input", { type: "text", value, placeholder: "推导", "aria-label": `${alias} ${label}`, onchange(e) {
        const items = e.target.value.split(",").map((item) => item.trim()).filter(Boolean);
        const previous = isObj(readMeta(alias, "modalities")) ? clone(readMeta(alias, "modalities")) : {};
        if (items.length) previous[key] = items; else delete previous[key];
        writeMeta(alias, "modalities", Object.keys(previous).length ? previous : undefined);
        deps.touch();
      } }));
    };
    const jsonControl = (alias: string, key: "options" | "variants") => {
      const value = readMeta(alias, key);
      return h("textarea", { rows: 3, spellcheck: "false", placeholder: "推导；留空清除", "aria-label": `${alias} ${key}`, value: value === undefined ? "" : JSON.stringify(value, null, 2), onchange(e) {
        const raw = e.target.value.trim();
        if (!raw) { writeMeta(alias, key, undefined); return; }
        try {
          const parsed = JSON.parse(raw);
          if (!isObj(parsed)) throw new Error("必须是对象");
          writeMeta(alias, key, parsed);
        } catch (error) { deps.showStatus(`${alias}.${key}：${(error as Error).message}`, "error"); e.target.value = value === undefined ? "" : JSON.stringify(value, null, 2); }
      } });
    };

    const cards = aliases.map((alias) => {
      const candidates = derived[alias];
      const override = metadata[alias];
      const effectiveProtocol = readMeta(alias, "protocol") ?? candidates?.protocols[0] ?? "responses";
      const protocolValue = readMeta(alias, "protocol");
      const nameValue = readMeta(alias, "name");
      const status = candidates
        ? `由 ${candidates.providers.join(" → ")} 提供 · 对外协议 ${effectiveProtocol}${candidates.protocols.length > 1 ? `（上游协议：${candidates.protocols.join("、")}）` : ""}`
        : "暂不生效：当前没有供应商提供这个别名";
      return h("details", { class: "card collapsible", open: isObj(override) },
        h("summary", {}, h("strong", {}, alias), h("span", { class: "hint" }, ` · ${candidates ? (override ? "已覆盖声明" : "推导声明") : "暂不生效"}`)),
        h("p", { class: "hint" }, status),
        h("div", { class: "grid" },
          h("label", { class: "inline" }, "对外协议", h("select", { "aria-label": `${alias} 对外协议`, onchange(e) { writeMeta(alias, "protocol", e.target.value === "" ? undefined : e.target.value); renderMain(); } },
            h("option", { value: "", selected: protocolValue === undefined }, `推导（${candidates?.protocols[0] ?? "responses"}）`),
            L.PROTOCOLS.map((protocol) => h("option", { value: protocol, selected: protocolValue === protocol }, protocol)))),
          h("label", { class: "inline" }, "显示名称", h("input", { type: "text", value: typeof nameValue === "string" ? nameValue : "", placeholder: "推导", "aria-label": `${alias} 显示名称`, oninput(e) { writeMeta(alias, "name", deps.textOf(e.target)); } })),
          boolControl(alias, "tool_call", "工具调用"), boolControl(alias, "reasoning", "推理"),
          boolControl(alias, "temperature", "温度参数"), boolControl(alias, "attachment", "附件"),
          numberControl(alias, "context", "上下文限额", "limit"), numberControl(alias, "output", "输出限额", "limit"),
          listControl(alias, "input", "输入模态"), listControl(alias, "output", "输出模态"),
          numberControl(alias, "input", "输入费用", "cost"), numberControl(alias, "output", "输出费用", "cost")),
        h("div", { class: "stack" },
          h("label", { class: "inline" }, "options", jsonControl(alias, "options")),
          h("label", { class: "inline" }, "variants", jsonControl(alias, "variants")),
          isObj(override) ? h("div", {}, h("button", { type: "button", class: "secondary small", onclick: () => resetMeta(alias) }, "恢复推导声明")) : null));
    });

    const addAlias = h("input", { type: "text", placeholder: "公开模型别名", "aria-label": "新增覆盖的公开模型别名", spellcheck: "false" });
    const addOverride = () => {
      const alias = addAlias.value.trim();
      if (!alias) return;
      const target = takeoverObject(true);
      const bucket = isObj(target.metadata) ? target.metadata : (target.metadata = {});
      if (!isObj(bucket[alias])) bucket[alias] = {};
      addAlias.value = "";
      renderMain(); deps.touch();
    };

    fill(deps.main,
      h("div", { class: "page-head" }, h("div", {}, h("h2", {}, "路由管理"), h("p", { class: "intro" }, "接管路由只向 Magpie 注册一个供应商：模型列表从所有启用上游推导，按供应商优先级和具体 key 调度，必要时转换协议。"))),
      deps.notices,
      deps.collapsibleCard("routes:takeover", "接管路由", "开启后只向 Magpie 注册固定 ID 为 advanced-provider 的一个供应商，由服务按下方优先级调度；关闭后恢复每个供应商独立注册。",
        h("div", { class: "grid" },
          h("div", { class: "field" },
            h("div", { class: "field-head" }, h("label", {}, "启用接管路由")),
            h("select", { "aria-label": "启用接管路由", onchange(e) {
              takeoverObject(true).enabled = e.target.value === "true";
              deps.touch();
            } },
              h("option", { value: "true", selected: takeover.enabled === true }, "开启"),
              h("option", { value: "false", selected: takeover.enabled !== true }, "关闭")),
            h("p", { class: "hint" }, "关闭后恢复每个供应商独立注册。开启后会话优先固定到具体 key，失败时回退并在成功后改绑。"),
            takeoverError)), { open: true }),
      deps.collapsibleCard("routes:order", "路由优先级", "拖动或使用按钮调整启用供应商的优先级。模型由多个供应商提供时按此顺序尝试；会话已绑定的 key 优先于这里的新顺序。调整只写 global.takeoverRouting.order，保存后生效。",
        [announcement,
          rows.length ? h("div", { class: "stack route-list" }, rows) : h("p", { class: "hint" }, "暂无启用的供应商。"),
          disabledIds.length ? h("p", { class: "hint" }, `已禁用并跳过：${disabledIds.join("、")}`) : null], { open: true }),
      deps.collapsibleCard("routes:declaration", "对外声明", "公开模型清单只来自各上游的模型别名，不在这里增删模型。以下字段仅覆盖向 Magpie 声明的元数据；留空或选择“推导”使用最高优先级候选上游的声明。没有候选上游的覆盖会保留但暂不生效。",
        [h("div", { class: "grid" },
          h("label", { class: "inline" }, "公开供应商名称", h("input", { type: "text", value: typeof providerMeta.name === "string" ? providerMeta.name : "", placeholder: "高级供应商", "aria-label": "公开供应商名称", oninput(e) { setProviderMeta(deps.textOf(e.target)); } }))),
          h("div", { class: "model-toolbar" }, addAlias, h("button", { type: "button", class: "ghost", onclick: addOverride }, "添加或编辑别名覆盖")),
          cards.length ? h("div", { class: "stack" }, cards) : h("p", { class: "hint" }, "暂无已知模型别名；仍可先添加覆盖，等上游提供该别名后生效。")], { open: true }));
  }

  return { takeoverObject, renderRoutes };
};
