// 基础字段控件：直接映射到配置值的控件，以及可复用的列表、键值与密钥输入；图形化 Cron。
globalThis.AutocompactBasics = function (deps: PageBasicsDeps): PageBasics {
  const { L, state, h, fill, touch, renderMain, balanceChoice, BALANCE_SPECS } = deps;
  const { isObj, clone, getPath, setPath, asList } = L;

  const numberOf = (input: HTMLInputElement) => (input.value.trim() === "" ? undefined : Number(input.value));
  const textOf = (input: HTMLInputElement | HTMLTextAreaElement) => (input.value === "" ? undefined : input.value);

  function field(ctx: PageContext, def: PageField, control: HTMLElement | null) {
    const key = def.path.join(".");
    const slot = h("span", { class: "error-text", role: "alert" });
    deps.getSlots().set(key, slot);
    const own = def.own ?? getPath(ctx.layer, def.path) !== undefined;
    const reset = own && !def.noReset
      ? h("button", { type: "button", class: "link", title: "清除此项，恢复继承或默认值", onclick() { ctx.set(def.path, undefined); renderMain(); touch(); } }, "重置")
      : null;
    return h("div", { class: `field${def.wide ? " wide" : ""}${def.disabled ? " disabled" : ""}` },
      h("div", { class: "field-head" }, h("label", {}, def.label), reset),
      control,
      def.hint ? h("p", { class: "hint" }, def.hint) : null,
      slot);
  }

  function inheritedText(ctx: PageContext, path: string[]) {
    const value = getPath(ctx.inherited, path);
    return value === undefined ? undefined : value;
  }

  const isInheritedScope = (ctx: PageContext) => ctx.kind !== "global";
  const effectiveInherited = (ctx: PageContext, def: PageBasicField) => {
    const value = inheritedText(ctx, def.path);
    return value === undefined ? def.def : value;
  };
  const inheritLabel = (ctx: PageContext, def: PageBasicField, value = effectiveInherited(ctx, def)) => {
    const shown = value === undefined ? "未设置" : typeof value === "object" ? "已配置" : String(value);
    return isInheritedScope(ctx) ? `继承（${shown}）` : `默认（${shown}）`;
  };

  function control(ctx: PageContext, def: PageBasicField) {
    const value = getPath(ctx.layer, def.path);
    const inherit = effectiveInherited(ctx, def);
    const placeholder = def.placeholder ?? (inherit === undefined || typeof inherit === "object" ? inheritLabel(ctx, def) : (isInheritedScope(ctx) ? "继承：" : "默认：") + inherit);
    const commit = (v: unknown) => { ctx.set(def.path, v); touch(); };
    switch (def.type) {
      case "text":
        return h("input", { type: "text", value: value ?? "", placeholder, spellcheck: "false", oninput: (e) => commit(textOf(e.target)) });
      case "cron":
        return cronEditor(value, inherit, placeholder, commit);
      case "textarea":
        return h("textarea", { rows: def.rows ?? 4, placeholder, spellcheck: "false", value: value ?? "", oninput: (e) => commit(textOf(e.target)) });
      case "int": case "ratio":
        return h("input", { type: "number", value: value ?? "", placeholder, min: def.min, max: def.max, step: def.type === "ratio" ? "0.05" : "1", oninput: (e) => commit(numberOf(e.target)) });
      case "bool": {
        const current = value === undefined ? "" : String(value);
        const inheritedBool = inherit === undefined ? def.def : inherit;
        const base = inheritLabel(ctx, def, inheritedBool).replace(String(inheritedBool), inheritedBool ? "开启" : "关闭");
        return h("select", { "aria-label": def.label, onchange(e) {
          ctx.set(def.path, e.target.value === "" ? undefined : e.target.value === "true");
          if (def.rerender) renderMain();
          touch();
        } },
          h("option", { value: "", selected: current === "" }, base),
          h("option", { value: "true", selected: current === "true" }, "开启"),
          h("option", { value: "false", selected: current === "false" }, "关闭"));
      }
      case "select":
        return h("select", { onchange: (e) => { commit(e.target.value === "" ? undefined : e.target.value); if (def.rerender) renderMain(); } },
          h("option", { value: "", selected: value === undefined }, inheritLabel(ctx, def, inherit)),
          def.options.map((o) => h("option", { value: o, selected: value === o }, o)));
      case "balance": {
        const inheritedBalance = balanceChoice(inherit);
        const display = inheritedBalance ? BALANCE_SPECS[inheritedBalance].name : "无效配置";
        const current = value === undefined ? "" : balanceChoice(value) ?? "__invalid_balance__";
        const balanceLabel = isInheritedScope(ctx) ? `继承（${display}）` : `默认（${display}）`;
        return h("select", { "aria-label": def.label, onchange: (e) => {
          if (e.target.value === "__invalid_balance__") return;
          commit(e.target.value === "" ? undefined : e.target.value);
          renderMain(); touch();
        } },
          h("option", { value: "", selected: current === "" }, balanceLabel),
          Object.entries(BALANCE_SPECS).map(([value, spec]) => h("option", { value, selected: current === value }, spec.name)),
          current === "__invalid_balance__" ? h("option", { value: "__invalid_balance__", selected: true }, `无效配置（${String(value)}）`) : null);
      }
      case "providerRef": {
        const ids = Object.entries(state.options.providers ?? {}).filter(([id, c]) => id !== ctx.name && isObj(c) && c.enabled !== false).map(([id]) => id);
        const inherited = getPath(ctx.inherited, def.path);
        const stale = value !== undefined && !ids.includes(value);
        const ownLabel = isInheritedScope(ctx) ? `继承（${inherited ?? "当前供应商本身"}）` : "默认（当前供应商本身）";
        return h("select", { onchange: (e) => commit(e.target.value === "" ? undefined : e.target.value) },
          h("option", { value: "", selected: value === undefined }, ownLabel),
          stale ? h("option", { value, selected: true }, `${value}（不可用）`) : null,
          ids.map((id) => h("option", { value: id, selected: value === id }, id)));
      }
      default: throw new Error(`未知字段类型 ${(def as PageBasicField).type}`);
    }
  }

  const simple = (ctx: PageContext, def: PageBasicField) => field(ctx, def, control(ctx, def));

  function cronEditor(value: string | undefined, inherit: string, placeholder: string, commit: (value?: string) => void) {
    const units = [
      { name: "分钟", start: 0, count: 60, every: "每分钟" },
      { name: "小时", start: 0, count: 24, every: "每小时" },
      { name: "日期", start: 1, count: 31, every: "不限" },
      { name: "月份", start: 1, count: 12, every: "每月" },
      { name: "星期", start: 0, count: 7, every: "不限" },
    ];
    const weekday = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    const label = (index: number, n: number) => index === 4 ? weekday[n] : String(n).padStart(2, "0");
    const input = h("input", { type: "text", class: "mono", "aria-label": "签到 Cron", spellcheck: "false", value: value ?? "", placeholder,
      oninput: () => update(textOf(input)) });
    const panel = h("div", { class: "cron-panel" });
    const note = h("p", { class: "hint" });
    let schedule = L.checkinCron.parse(value === undefined ? inherit : value);
    let active = -1;
    let choices: HTMLButtonElement[] = [];
    let step: HTMLSelectElement | undefined;
    const summaries = units.map((_, i) => h("strong", { id: `cron-value-${i}` }));
    const tabs = units.map(({ name }, i) => h("button", { type: "button", "aria-label": `编辑${name}`, "aria-describedby": `cron-value-${i}`, onclick() {
      active = active === i ? -1 : i;
      if (active !== -1) openPanel(active);
      sync();
    } }, name, summaries[i]));
    const graphic = h("div", { class: "cron-graphic" }, h("div", { class: "cron-fields" }, tabs), panel, note);

    function update(next?: string) {
      schedule = L.checkinCron.parse(next === undefined ? inherit : next);
      sync();
      commit(next);
    }
    function replace(part: string) {
      const fields = schedule!.fields;
      if (fields[active] === part) return;
      fields[active] = part;
      input.value = fields.join(" ");
      update(input.value);
    }
    function openPanel(index: number) {
      const { name, start, count } = units[index];
      const shortcut = (title: string, part: string) => h("button", { type: "button", class: "secondary small", onclick: () => replace(part) }, title);
      step = index === 4 ? undefined : h("select", { "aria-label": `${name}步长`, onchange(e) { replace(`*/${e.target.value}`); } },
        h("option", { value: "", disabled: true }, "选择步长"),
        Array.from({ length: count - 2 }, (_, i) => h("option", { value: i + 2 }, `每 ${i + 2} ${["分钟", "小时", "天", "个月"][index]}`)));
      choices = Array.from({ length: count }, (_, i) => {
        const n = start + i;
        return h("button", { type: "button", "aria-label": `${name} ${label(index, n)}`, onclick() {
          const { fields, values } = schedule!;
          const selected = new Set(fields[index] === "*" ? [] : values[index]);
          if (!selected.delete(n)) selected.add(n);
          replace(selected.size ? [...selected].sort((a, b) => a - b).join(",") : "*");
        } }, label(index, n));
      });
      fill(panel, h("div", { class: "cron-tools" }, shortcut("不限", "*"), step,
        index === 4 ? [shortcut("周一至周五", "1-5"), shortcut("周末", "0,6")] : null,
        h("span", { class: "hint" }, "可多选，取消最后一项恢复不限")),
        h("div", { class: `cron-values cron-values-${index}`, role: "group", "aria-label": name }, choices));
    }
    function sync() {
      graphic.hidden = !schedule;
      if (!schedule) return;
      const { fields, values, both } = schedule;
      units.forEach(({ every }, i) => {
        const part = fields[i];
        let summary = part;
        if (part === "*") summary = every;
        else if (values[i].size === 1) summary = label(i, values[i].values().next().value!);
        else if (i === 4 && part === "1-5") summary = "周一至五";
        else if (i === 4 && part === "0,6") summary = "周末";
        else if (part.length > 6) summary = `${values[i].size} 项`;
        summaries[i].textContent = summary;
        tabs[i].setAttribute("aria-expanded", String(i === active));
        tabs[i].setAttribute("title", part);
      });
      note.textContent = fields[2] !== "*" && fields[4] !== "*" ? (both ? "日期和星期需同时匹配。" : "日期和星期匹配任一项即可。") : "";
      panel.hidden = active === -1;
      if (active === -1) return;
      const part = fields[active];
      if (step) {
        const stride = part.startsWith("*/") ? Number(part.slice(2)) : 0;
        step.value = stride > 1 && stride < units[active].count ? String(stride) : "";
      }
      choices.forEach((button, i) => button.setAttribute("aria-pressed", String(part !== "*" && values[active].has(units[active].start + i))));
    }
    sync();
    return h("div", { class: "stack" }, input, graphic);
  }

  // 字符串列表（baseURL / models 数组）。
  function listEditor(ctx: PageContext, def: PageListField, { write, read }: { read(): string[]; write(items: string[]): void }) {
    const wrap = h("div", { class: "list" });
    const rows = () => read();
    const render = () => {
      const stored = rows(), items = stored.length ? stored : [""];
      fill(wrap,
        ...items.map((item, i) => {
          const input = h("input", { type: def.secret ? "password" : "text", value: item, autocomplete: "off", spellcheck: "false", placeholder: def.placeholder ?? "",
            ...(def.secret ? { "aria-label": i === 0 ? (def.ariaLabel ?? def.label) : `${def.ariaLabel ?? def.label} ${i + 1}` } : {}),
            oninput: (e) => { const next = rows(); next[i] = e.target.value; write(next); touch(); } });
          return h("div", { class: "row" }, input,
            def.secret ? h("button", { type: "button", class: "icon", title: "显示/隐藏", onclick() { input.type = input.type === "password" ? "text" : "password"; } }, "👁") : null,
            h("button", { type: "button", class: "icon", title: "移除", onclick() { const next = rows(); next.splice(i, 1); write(next); render(); touch(); } }, "✕"));
        }),
        h("button", { type: "button", class: "ghost", onclick() { const next = rows(); next.push(""); write(next); render(); touch(); } }, def.addLabel));
    };
    render();
    return wrap;
  }

  function urlOrKeyField(ctx: PageContext, def: PageField & PageListField) {
    const read = () => asList(getPath(ctx.layer, def.path)).map(String);
    const write = (items: string[]) => {
      const value = items.length === 0 || (items.length === 1 && items[0] === "") ? undefined : items.length === 1 ? items[0] : items;
      ctx.set(def.path, value);
    };
    return field(ctx, def, listEditor(ctx, def, { read, write }));
  }

  // 名称/值成对列表。read 返回 [[名称, 值], ...]，write 接收同样的结构。
  function kvList(read: () => PagePair[], write: (entries: PagePair[]) => void, addLabel: string) {
    const wrap = h("div", { class: "list" });
    const render = () => {
      fill(wrap,
        ...read().map(([name, value], i) => h("div", { class: "row" },
          h("input", { type: "text", value: name, placeholder: "名称", spellcheck: "false", "aria-label": "名称", onchange(e) { const next = read(); next[i][0] = e.target.value; write(next); touch(); } }),
          h("input", { type: "text", value: value as string, placeholder: "值", spellcheck: "false", "aria-label": "值", oninput(e) { const next = read(); next[i][1] = e.target.value; write(next); touch(); } }),
          h("button", { type: "button", class: "icon", title: "移除", onclick() { const next = read(); next.splice(i, 1); write(next); render(); touch(); } }, "✕"))),
        h("button", { type: "button", class: "ghost", onclick() {
          const next = read(); let name = "x-header", k = 2;
          while (next.some(([n]) => n === name)) name = `x-header-${k++}`;
          next.push([name, ""]); write(next); render(); touch();
        } }, addLabel));
    };
    render();
    return wrap;
  }

  function secretInput(label: string, value: string | undefined, write: (value: string) => void, { caption = label, placeholder }: { caption?: string; placeholder?: string } = {}) {
    const input = h("input", { type: "password", value: value ?? "", placeholder, autocomplete: "off", spellcheck: "false", "aria-label": label,
      oninput: (e) => { write(e.target.value); touch(); } });
    return h("label", { class: "inline grow" }, caption, h("div", { class: "row" }, input,
      h("button", { type: "button", class: "icon", title: `显示/隐藏${label}`, "aria-label": `显示/隐藏${label}`, onclick() { input.type = input.type === "text" ? "password" : "text"; } }, "👁")));
  }

  return { numberOf, textOf, field, control, simple, cronEditor, listEditor, urlOrKeyField, kvList, secretInput };
};
