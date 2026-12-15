"use strict";
(() => {
    function expand(field, min, max, weekday = false) {
        const values = new Set();
        for (const item of field.split(",")) {
            const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
            if (!match)
                return null;
            const [, base, from, to, stride] = match;
            if (stride !== undefined && base !== "*" && to === undefined)
                return null;
            const start = base === "*" ? min : Number(from);
            const end = base === "*" ? max : Number(to ?? from);
            const step = Number(stride ?? 1);
            if (start < min || end > max || start > end || !Number.isSafeInteger(step) || step < 1)
                return null;
            for (let n = start; n <= end; n += step)
                values.add(weekday && n === 7 ? 0 : n);
        }
        return values;
    }
    function parse(value) {
        if (typeof value !== "string")
            return null;
        const fields = value.trim().split(/\s+/);
        if (fields.length !== 5)
            return null;
        const minutes = expand(fields[0], 0, 59), hours = expand(fields[1], 0, 23);
        const days = expand(fields[2], 1, 31), months = expand(fields[3], 1, 12), weekdays = expand(fields[4], 0, 7, true);
        if (!minutes || !hours || !days || !months || !weekdays)
            return null;
        const both = fields[2].startsWith("*") || fields[4].startsWith("*");
        return { fields, values: [minutes, hours, days, months, weekdays], both };
    }
    globalThis.AutocompactCheckinCron = {
        defaultExpression: "5 0 * * *",
        invalidMessage: "必须是有效的五段 Cron 表达式（分 时 日 月 周）",
        parse,
        compile(value) {
            const parsed = parse(value);
            if (!parsed)
                return null;
            const { values: [minutes, hours, days, months, weekdays], both } = parsed;
            return (date) => {
                if (!minutes.has(date.getMinutes()) || !hours.has(date.getHours()) || !months.has(date.getMonth() + 1))
                    return false;
                const day = days.has(date.getDate()), weekday = weekdays.has(date.getDay());
                return both ? day && weekday : day || weekday;
            };
        },
    };
})();
