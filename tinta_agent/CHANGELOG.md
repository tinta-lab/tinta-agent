# Changelog

## 2026.12.0
**Support access**
- Access now always ends. If Home Assistant or the agent was restarting at the moment it was closed, the "Tinta Support" user could stay behind; the agent now remembers the open session and keeps trying until Home Assistant confirms that the user is gone.
- Turning off the "Tinta Support Access" switch takes effect immediately, even without a connection to Tinta Lab, and is final for that session.
- After a restart of Home Assistant the switch can no longer open access by itself.
- The check for new administrators covers the whole session. After a reconnect it used to start over and could miss one.
- If Tinta Lab can't be reached when you turn the switch on, a message in Home Assistant says so.

**Remote access**
- Works with Home Assistant 2026.8 and later. New installations no longer read the web server settings from `configuration.yaml` and listen on port 80; the agent now uses Home Assistant's own settings (Settings → System → Network). If remote access was blocked, Home Assistant restarts once after this update.
- The section the agent had added to `configuration.yaml` is removed where it is no longer used, and with it the repair notice about it.

**Privacy**
- Only the number of changes made by support is sent to Tinta Lab, no longer which devices were changed.

**Automations**
- Automations from Tinta Lab are really created now (earlier versions called a service Home Assistant doesn't have). They start switched off, can be edited like your own, and are never overwritten.

**Connection**
- A lost connection to Home Assistant no longer leaves the agent waiting forever; everything resumes after a restart or update of Home Assistant.
- After being refused by Tinta Lab the agent asks again every minute instead of staying offline until it is restarted.
- Commands from Tinta Lab are answered with their actual result.

**Under the hood**
- Every change is tested against the current Home Assistant release. Updated dependencies (security fixes in ws).

## 2026.11.0
- Privacy: the agent no longer sends device names or states to Tinta Core. Until now it forwarded the state of lights, switches, covers, climate and alarm panels (`state_update`) on every change and every 5 minutes; Tinta Core discarded them, but the data still left the home. Only the support access toggle is forwarded now; the 5-minute metrics stay numbers only (CPU, memory, disk, uptime, number of devices and automations).

## 2026.10.0
- Установка: статус настройки теперь виден прямо в Home Assistant (уведомление «Tinta Agent — настройка»), а не только в журнале аддона: «откройте ссылку и подтвердите» (со ссылкой), «код недействителен/истёк», «сервер Tinta недоступен», «код не введён».
- Установка: при недействительном/истёкшем коде или пустой конфигурации аддон больше не завершается (раньше он просто выглядел «остановленным» без объяснений), а показывает уведомление и ждёт нового кода.
- Установка: в поле кода можно вставить всю ссылку установки или код с пробелами — агент сам извлекает код.
- Установка: понятные названия и описания полей конфигурации (de/en/ru/it) и вкладка «Документация» с инструкцией.
- Fix: если в `configuration.yaml` уже есть секция `http:` без `trusted_proxies`, агент теперь сам добавляет `use_x_forwarded_for`/`trusted_proxies` с нужным отступом (раньше только предупреждал в логе, а удалённый доступ через туннель отвечал 400).
- Баннеры Tinta Support в HA теперь на языке интерфейса HA (de/en/ru/it), а не всегда на русском.

## 2026.9.2
- Fix: устранены циклы перезапуска при enrollment, вызванные ожидаемым HTTP 403.
- Улучшена обработка повторных попыток при временных ошибках enrollment.

## 2026.9.1
- Feature: агент теперь сам управляет своим Cloudflare Tunnel (`src/cloudflared-tunnel.ts`), используя токен, который Tinta Core уже возвращает при enroll/register. Отдельный add-on Cloudflared или ручная вставка tunnel token клиенту больше не нужны; токен переподтверждается при каждом успешном register, поэтому агенты, установленные до этой версии, или туннели, пересозданные на стороне сервера, донастраиваются автоматически.
- Security: пост-сессионный аудит HA (`src/ha-security-audit.ts`) — при каждой support-сессии агент снимает снимок состояния аутентификации HA сразу после выдачи доступа и ещё раз перед отзывом, сравнивает их (новые admin-пользователи, новые входы, изменённые учётные данные), автоматически удаляет любого обнаруженного нового admin-пользователя и сообщает о каждой находке в Tinta Core событием `security_alert`.
- Security: `cloudflared` теперь закреплён на конкретный релиз (2026.9.1) с SHA-256 для каждой архитектуры, вместо `releases/latest/download/...` — этот бинарник получает полный контроль над сетевым туннелем агента, поэтому нефиксированная загрузка "latest" была реальным риском цепочки поставок.
- **Fix (важно): каждая multi-arch сборка минимум с 2026.8.1 публиковала под тегами `linux/arm64` и `linux/arm/v7` фактически amd64-содержимое** — базовый образ Home Assistant всегда выбирался как `amd64-base` независимо от целевой платформы. Любая установка этого add-on на ARM-оборудовании не могла запуститься. Исправлено: каждая архитектура теперь собирается из явно закреплённого по платформе базового образа (`amd64-base`/`aarch64-base`/`armv7-base`), выбираемого автоматически через BuildKit.
- Fix: `config.yaml` больше не показывает `tinta_client_id`/`tinta_agent_token` как поля для заполнения — они самостоятельно заполняются агентом при первом enroll через install-токен и сохраняются в `/data`; показ их как пустых обязательных полей только запутывал при установке.

## 2026.8.3
- Security: `tinta-support` HA user reverted to `system-admin` (from the `system-users` change in 2026.8.1). Home Assistant enforces `require_admin` at the backend for editing automations/integrations, restarting HA, and Supervisor/add-on operations — `system-users` blocked support staff from actually fixing anything, not just from a UI panel. Client owner accepted the tradeoff; the account remains short-lived (deleted on revoke/TTL expiry) with a fresh password every grant, and every session is logged in AccessLog.
- Fix: clean up every duplicate orphaned `tinta-support` user left behind by failed grant cycles, not just the most recent one.

## 2026.8.1
- Security: `tinta-support` HA user now created with `system-users` role (was `system-admin`). Support staff can control devices but cannot access HA admin panel, user management or Supervisor.
- Security: `buildHACommand` now throws on unknown entity types instead of forwarding arbitrary HA service calls.
- Security: local TTL timer — agent auto-revokes `tinta-support` user when access expires, even if backend is offline.

## 2026.4.15
- Баннер в HA показывает имя сотрудника поддержки и время истечения доступа
- Время истечения доступа отображается клиенту в реальном времени

## 2026.4.14
- Fix: агент больше не пересылает состояния сенсоров/бинарных сенсоров в Tinta Core (только управляемые сущности)

## 2026.4.13
- Fix: синхронизация toggle состояния при подключении к Core (а не до)
- Docker-образ пересобран

## 2026.4.12
- Activity log: агент отправляет журнал действий поддержки при отзыве доступа
- HA Access Toggle: клиент может управлять доступом поддержки из HA UI (`input_boolean.tinta_support_access`)
- Multi-client ecosystem: `ecosystem.config.js` поддерживает несколько клиентов через `clients/*.env`

## 2026.4.11
- Fix: пересоздание HA-пользователя при каждом grant вместо смены пароля

## 2026.4.10
- Fix: корректная активация/деактивация HA-пользователя через `auth/update`

## 2026.4.9
- Удаление HA-пользователя при отзыве доступа для немедленного завершения всех сессий

## 2026.4.8
- Ротация пароля `tinta-support` при каждом переключении доступа

## 2026.4.7
- Привязка toggle доступа поддержки к `is_active` HA-пользователя

## 2026.4.6
- Auto-create `tinta-support` HA-пользователь с аватаром при старте агента

## 2026.4.5
- Fix: корректный патчинг `trusted_proxies` (RFC1918), `external_url` через Supervisor API

## 2026.4.4
- Автоконфигурация HA для работы через Cloudflare Tunnel

## 2026.4.3
- HA Supervisor add-on: Dockerfile, run.sh, config.yaml, icon.png

## 2026.4.2
- Release channels, поддержка ARM/v7, удалённая диагностика, self-heal при потере соединения

## 2026.4.1
- Первый релиз: подключение к Tinta Core, метрики, управление сущностями, поддержка Supervisor
