// Закладка для браузера адміна: на сторінці графіка ДТЕК копіює графік усіх груп стисло — в одне повідомлення Telegram.
// Запускається лише вручну; бере те, що вже є на відкритій сторінці, запитів не робить.
// Скласти закладку: node tools/build-bookmarklet.mjs schedule
(async () => {
  try {
    const fact = typeof DisconSchedule === "undefined" ? null : DisconSchedule.fact;
    if (!fact?.update || !Object.keys(fact.data || {}).length) return alert("На сторінці немає графіка.");
    // по дві половини на годину: «-» — світла немає, «?» — можливо немає (у тексті «?2-9»)
    const HALF = { yes: "++", no: "--", first: "-+", second: "+-", maybe: "??", mfirst: "?+", msecond: "+?" };
    const time = (i) => (i >> 1) + (i % 2 ? ":30" : "");
    const hours = (g, day) => {
      let s = "";
      for (let h = 1; h <= 24; h++) {
        const v = HALF[day[h]];
        if (!v) throw new Error(`група ${g}, година ${h}: невідоме значення «${day[h]}»`);
        s += v;
      }
      return [...s.matchAll(/-+|\?+/g)].map((m) => `${m[0][0] === "?" ? "?" : ""}${time(m.index)}-${time(m.index + m[0].length)}`).join(",") || "немає";
    };
    const out = ["Графік ДТЕК", `Оновлено: ${fact.update}`];
    const days = [];
    for (const ts of Object.keys(fact.data).sort()) {
      const date = new Date(ts * 1000).toLocaleDateString("uk-UA", {
        timeZone: "Europe/Kyiv",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      });
      // однакові графіки — одним рядком: «9,21,33,45,57: 2-9,11:30-19:30,23-24»
      const by = new Map();
      const groups = Object.keys(fact.data[ts]).map((g) => [g.replace(/^GPV/, "").replace(/\.1$/, ""), fact.data[ts][g]]);
      for (const [g, day] of groups.sort((a, b) => a[0] - b[0])) {
        const t = hours(g, day);
        by.set(t, [...(by.get(t) || []), g]);
      }
      days.push(`${date} (груп: ${groups.length})`);
      out.push(date, ...[...by].map(([t, g]) => `${g.join(",")}: ${t}`));
    }
    const text = out.join("\n");
    const info = `Оновлено ДТЕК: ${fact.update}\n${days.join("\n")}\n\nЯкщо сторінку відкрито давно, спершу оновіть її.`;
    const long = text.length > 4096 ? "\nУвага: текст задовгий для одного повідомлення Telegram." : "";
    try {
      await navigator.clipboard.writeText(text);
      alert(`Графік скопійовано. Вставте боту.\n\n${info}${long}`);
    } catch {
      // браузер не дав скопіювати сам — показуємо виділений текст
      const box = document.createElement("textarea");
      box.value = text;
      box.style.cssText = "position:fixed;inset:10% 10%;width:80%;height:60%;z-index:2147483647;background:#fff;color:#000";
      document.body.append(box);
      box.select();
      box.onblur = () => box.remove();
      alert(`Натисніть Ctrl+C і вставте боту.\n\n${info}${long}`);
    }
  } catch (e) {
    alert(`Помилка: ${e.message}`);
  }
})();
