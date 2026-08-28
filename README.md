# 3D Track Viewer

Простой веб-сайт для загрузки GPX-трека и просмотра маршрута на 3D спутниковой карте с рельефом.

## Возможности

- загрузка GPX через кнопку или drag-and-drop;
- 3D-карта: спутник + DEM terrain + hillshade;
- автоматическое подтягивание высот с карты, если их нет в GPX;
- статистика маршрута: длина, набор/сброс, мин/макс высота.

## Локальный запуск

```bash
npm install
npm run dev
```

Откройте http://localhost:3000

## GitHub Pages

Сайт публикуется автоматически при пуше в `main`:

https://shureck.github.io/3d-map/

В настройках репозитория GitHub → **Settings → Pages** выберите источник **GitHub Actions**.

## Сборка

```bash
npm run build
```

Для локальной проверки GitHub Pages-версии:

```bash
GITHUB_PAGES=true npm run build
npx serve out
```

Сайт будет доступен с base path `/3d-map`.
