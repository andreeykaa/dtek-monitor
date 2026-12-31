// Закладка для браузера адміна: на сторінці графіка ДТЕК копіює групи всіх будинків вибраної вулиці.
// Запускається лише вручну; один запит із відкритої вкладки, нікуди нічого не надсилає.
// Скласти закладку: node tools/build-bookmarklet.mjs
(async () => {
  try {
    const meta = (n) => document.querySelector(`meta[name="${n}"]`)?.content;
    const street = (document.querySelector("#street")?.value || prompt("Вулиця, точно як на сайті:") || "").trim();
    if (!street) return;
    const headers = { "X-Requested-With": "XMLHttpRequest" };
    if (meta("csrf-token")) headers["X-CSRF-Token"] = meta("csrf-token");
    const r = await fetch(meta("ajaxUrl") || "/ua/ajax", {
      method: "POST",
      headers,
      body: new URLSearchParams({ "data[0][name]": "street", "data[0][value]": street, method: "getHomeNum" }),
    });
    const text = await r.text();
    let houses;
    try {
      houses = Object.entries(JSON.parse(text).data || {});
    } catch {
      return alert(`Сайт не віддав дані (код ${r.status}).`);
    }
    if (!houses.length) return alert(`Для «${street}» будинків немає. Виберіть вулицю з підказок сайту.`);
    // «33.1: 1; 3; 5А», «1.1+33.1: 7» — дві групи, «-: 9» — групу не вказано
    const by = new Map();
    for (const [house, h] of houses) {
      const g = (h?.sub_type_reason || []).map((x) => x.replace(/^GPV/, "")).join("+") || "-";
      by.set(g, [...(by.get(g) || []), house]);
    }
    const out = [`Групи: ${street}`, ...[...by].map(([g, list]) => `${g}: ${list.join("; ")}`)].join("\n");
    const long = out.length > 4096 ? "\nУвага: текст задовгий для одного повідомлення Telegram." : "";
    try {
      await navigator.clipboard.writeText(out);
      alert(`Скопійовано: ${street}, будинків: ${houses.length}. Вставте боту.${long}`);
    } catch {
      // браузер не дав скопіювати сам — показуємо виділений текст
      const box = document.createElement("textarea");
      box.value = out;
      box.style.cssText = "position:fixed;inset:10% 10%;width:80%;height:60%;z-index:2147483647;background:#fff;color:#000";
      document.body.append(box);
      box.select();
      box.onblur = () => box.remove();
      alert(`Натисніть Ctrl+C і вставте боту.${long}`);
    }
  } catch (e) {
    alert(`Помилка: ${e.message}`);
  }
})();
