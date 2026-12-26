# Интеграция fast-anything с River Pilot

Этот каталог отделён от замороженного апстрима. Файлы `fast-anything` / `fast-optimize` /
`fast-resources` / `fast-verify` — адаптированные копии скиллов из апстрима
(EL4CTEO/fast-anything 4.0.1). Инструмент работает через CLI: у River Pilot нет
MCP-клиента, поэтому вызовы `fast_*` заменены командами `fast-anything ... --json --compact`.

Апстрийм зафиксирован: см. `FROZEN.json`. Его файлы не меняем.
Новые возможности делаем здесь либо в отдельных ветках интеграции.

## Установка на Linux-x64

Из этого каталога:

```sh
bash scripts/install-host.sh
```

Скрипт:
- кладёт Node 24.24.0 в `~/.local/lib/nodejs` и делает симлинки `node`, `npm`, `npx` в `~/.local/bin`;
- ставит `@el4cteo/fast-anything` глобально с префиксом `~/.local`;
- кладёт четыре скилла в `~/.agents/skills/` (уже существующие не перезаписывает без `REPLACE_SKILLS=1`);
- при отсутствии `python` создаёт симлинк на `python3`;
- проверяет установку через `fast-anything doctor`.

Ничего не трогает в проекте пользователя и в замороженном апстриме.
По умолчанию состояние fast-anything хранится в `~/.fast-anything` (вне проекта).

## Проверено

- Node 24.24.0, fast-anything 4.0.1, Ubuntu Linux x64.
- `inspect → scan → context → plan → go` для Kimi K3.1-Pro и DeepSeek V4.1-Flash;
  на примере `ts-invoices` обе модели получили `go → verified` (ускорение около 4.2×).
- Все шесть демо (`speed`, `cpu`, `memory`, `resources`, `leaks`, `matrix`) прошли.
- Свежий тред River Pilot видит все четыре скилла; CLI доступен без изменения PATH.
