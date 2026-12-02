# Browse: локаторы вместо snapshot refs

Проверено 2026-12-02 по официальному исходному коду `anomalyco/browse`, ветка `dev`. Это статическое исследование: браузерные вызовы не запускались. Неизменяемый commit SHA получить не удалось; ссылки на `dev` могут измениться.

## Выполнение по локатору

Browse поддерживает `selector` наряду с `ref`. В схемах инструментов selector — строка CSS/Playwright; используется при отсутствии ref и должен соответствовать ровно одному элементу. Описаны семантические селекторы `role=button[name="Save"]`, `label=Email`, `placeholder=Search`, `testid=submit`, цепочки `>>` и вход во frame. Источник: [tools.rs, строки 1705–1715](https://github.com/anomalyco/browse/blob/dev/rust/crates/browse-page/src/tools.rs#L1705-L1715).

Пример аргументов инструмента, иллюстрирующий эту схему:

```json
{"tab": 1, "selector": "role=button[name=\"Save\"]"}
```

В `execute` реализован слой `Locator`: `getByRole`, `getByText`, `getByLabel`, `getByPlaceholder`, `getByTestId` строят селекторы. `_target()` передаёт либо ref, либо selector инструменту. `click()` и `fill()` используют этот механизм. Ref нельзя свободно комбинировать с другими локаторами; он остаётся отдельным способом адресации. Источник: [prelude.js, строки 158–179 и 190–258](https://github.com/anomalyco/browse/blob/dev/rust/crates/browse-script/src/prelude.js#L158).

Пример синтаксиса из изученной реализации, без проверки исполнения:

```js
await page.getByRole("button", { name: "Save", exact: true }).click()
```

## Что содержится в snapshot

Compact snapshot хранит selector, роль, имя и frame во внутреннем отображении `ref → RefTarget`. Но текстовая строка snapshot выводит ref и детали, а не selector. Поля `Options` не содержат режима экспорта селекторов. Ref identity включает selector/роль/имя/frame. Источник: [snapshot.rs, строки 65–96, 187–211, 839–851](https://github.com/anomalyco/browse/blob/dev/rust/crates/browse-page/src/snapshot.rs#L839).

Режим `aria` — отдельный путь: refs имеют вид `a<n>` / `f<frame>a<n>`, а `refs.aria` хранит tab, поколение документа и набор ids. Его нельзя считать тем же compact registry с готовыми selector. Источник: [snapshot.rs, строки 889–949](https://github.com/anomalyco/browse/blob/dev/rust/crates/browse-page/src/snapshot.rs#L889).

Публичная Rust-функция `snapshot_refs()` возвращает только id, роль и accessible name: selector из внутреннего registry в этот результат не включён. Источник: [lib.rs, строки 41–47](https://github.com/anomalyco/browse/blob/dev/rust/crates/browse-page/src/lib.rs#L41-L47).

## Вывод для записи траектории

Вывод из исследованных интерфейсов: агент может читать a11y snapshot, выбирать роль/имя и сразу вызывать действие через `selector` либо `getByRole`. Тогда записывающему расширению достаточно сохранить фактический локатор вызова. Это не требует переименования ref в locator.

Автоматический экспорт точного локатора для произвольного уже записанного ref не подтверждён: внутренние данные compact snapshot существуют, но рассмотренные публичные выходы не экспортируют selector. Восстановление только по роли/имени — отдельная эвристика; она нуждается в проверке уникальности, scope и frame. Это проектный вывод, а не проверенная функция Browse.
