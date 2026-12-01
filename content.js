/**
 * Кинопоиск — GO СМОТРЕТЬ
 *
 * Добавляет на страницы карточек фильмов и сериалов Кинопоиска кнопку
 * «GO СМОТРЕТЬ», которая по умолчанию открывает ТЕКУЩУЮ страницу (тот же
 * URL целиком, включая query-параметры и hash) в новой вкладке.
 *
 * Домен, на который ведёт кнопка, настраивается константой TARGET_DOMAIN
 * в начале этого файла: по умолчанию она пустая, и кнопка открывает
 * страницу как есть. Если задать в TARGET_DOMAIN конкретный домен, кнопка
 * сохранит путь/параметры/hash текущей страницы, но откроет их на этом
 * домене вместо текущего.
 *
 * Особенности реализации:
 *  - Кинопоиск — SPA, маршруты меняются без полной перезагрузки страницы.
 *    Поэтому отслеживаем history.pushState/replaceState, событие popstate
 *    и MutationObserver, чтобы вовремя показывать/скрывать/обновлять кнопку.
 *  - Кнопка не дублируется: перед вставкой всегда проверяем, не вставлена
 *    ли она уже, и переиспользуем существующий узел.
 *  - Если ожидаемый контейнер верстки Кинопоиска не найден (верстка сайта
 *    может меняться), используется надёжный fallback — фиксированная
 *    плашка в самом верху страницы, которая не ломает остальную верстку.
 */

(() => {
  'use strict';

  // ===========================================================================
  // НАСТРОЙКА ДОМЕНА — редактируй только эту строку, если хочешь, чтобы кнопка
  // открывала текущую страницу на другом домене вместо kinopoisk.ru.
  //
  // Как это работает:
  //   - Если TARGET_DOMAIN = '' (пустая строка) — кнопка открывает ТЕКУЩУЮ
  //     страницу без изменений (поведение по умолчанию).
  //   - Если указать домен, например 'TARGET_DOMAIN = 'example.ru'' —
  //     кнопка откроет тот же путь страницы (/film/123456/ или
  //     /series/123456/...), с теми же query-параметрами и hash, но на
  //     указанном домене: https://example.ru/film/123456/?...
  //
  // Формат значения: только домен, без "https://" и без слэша на конце.
  // Примеры правильных значений: 'example.ru', 'www.example.com'
  //
  // После изменения этой строки: зайди в chrome://extensions и нажми значок
  // обновления (🔄) на карточке этого расширения, чтобы изменения вступили
  // в силу.
  // ===========================================================================
  const TARGET_DOMAIN = 'kinokino.vip';

  const BUTTON_ID = 'kp-go-smotret-button';
  const FALLBACK_BAR_ID = 'kp-go-smotret-fallback-bar';
  const BUTTON_TEXT = 'GO СМОТРЕТЬ';

  // Регулярное выражение для страниц карточек фильмов/сериалов, включая
  // вложенные разделы: /film/123456/, /series/123456/cast/,
  // /series/123456/episodes/, /film/123456/watch/ и т.п.
  const CARD_PATH_RE = /^\/(film|series)\/(\d+)(\/.*)?\/?$/;

  let currentObserver = null;
  let lastRenderedKey = null; // "<type>:<id>" последней страницы, под которую рендерили кнопку

  /**
   * Определяет, находимся ли мы на странице карточки фильма/сериала.
   * Возвращает { type: 'film'|'series', id: string } или null.
   */
  function detectCardPage() {
    const match = window.location.pathname.match(CARD_PATH_RE);
    if (!match) return null;
    const [, type, id] = match;
    return { type, id };
  }

  /**
   * Ищет наиболее подходящий контейнер в верхней части карточки фильма,
   * куда логично вставить кнопку (рядом с заголовком/блоком действий).
   * Если ничего подходящего не нашли — возвращает null, тогда
   * используется fallback-плашка.
   */
  function findInsertionTarget() {
    const selectors = [
      // Основные кандидаты: заголовок фильма / блок с действиями на карточке.
      '[data-tid="8cb1a46f"]',      // верхний блок карточки (может отсутствовать в других версиях верстки)
      'h1[data-tid]',
      'div[class*="styles_root"][class*="filmPageOverall" i]',
      'h1',
    ];

    for (const selector of selectors) {
      try {
        const el = document.querySelector(selector);
        if (el && el.isConnected) {
          return el;
        }
      } catch (_) {
        // Невалидный/неподдерживаемый селектор в текущей верстке — пропускаем.
      }
    }
    return null;
  }

  /** Удаляет кнопку и fallback-плашку, если они есть в DOM. */
  function removeExistingButton() {
    const existingButton = document.getElementById(BUTTON_ID);
    if (existingButton) {
      existingButton.remove();
    }
    const existingBar = document.getElementById(FALLBACK_BAR_ID);
    if (existingBar) {
      existingBar.remove();
    }
  }

  /** Создаёт DOM-элемент кнопки (без вставки в документ). */
  function createButtonElement() {
    const button = document.createElement('button');
    button.id = BUTTON_ID;
    button.type = 'button';
    button.className = 'kp-go-smotret-btn';
    button.setAttribute('aria-label', BUTTON_TEXT);

    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('width', '18');
    icon.setAttribute('height', '18');
    icon.setAttribute('aria-hidden', 'true');
    icon.classList.add('kp-go-smotret-icon');
    icon.innerHTML = '<path d="M8 5v14l11-7z" fill="currentColor"></path>';

    const label = document.createElement('span');
    label.className = 'kp-go-smotret-label';
    label.textContent = BUTTON_TEXT;

    button.appendChild(icon);
    button.appendChild(label);

    button.addEventListener('click', handleButtonClick);

    return button;
  }

  /**
   * Строит итоговый URL, который будет открыт по клику.
   *
   * Если TARGET_DOMAIN не задан (пустая строка) — возвращает текущий
   * адрес страницы без изменений.
   *
   * Если TARGET_DOMAIN задан — сохраняет путь, query-параметры и hash
   * текущей страницы, но подставляет указанный домен вместо текущего.
   */
  function buildTargetUrl() {
    const currentUrl = new URL(window.location.href);

    const trimmedDomain = TARGET_DOMAIN.trim();
    if (trimmedDomain === '') {
      return currentUrl.href;
    }

    // Убираем возможный "https://"/"http://" и конечный слэш, если их
    // по ошибке добавили в TARGET_DOMAIN, чтобы не получить битый URL.
    const cleanedDomain = trimmedDomain
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '');

    const targetUrl = new URL(currentUrl.href);
    targetUrl.hostname = cleanedDomain;

    return targetUrl.href;
  }

  /**
   * Обработчик клика: открывает рассчитанный URL (см. buildTargetUrl) —
   * либо текущую страницу как есть, либо тот же путь на домене из
   * TARGET_DOMAIN, если он указан.
   */
  function handleButtonClick(event) {
    event.preventDefault();
    const targetUrl = buildTargetUrl();
    window.open(targetUrl, '_blank', 'noopener,noreferrer');
  }

  /** Вставляет кнопку в найденный целевой контейнер (перед ним). */
  function insertIntoTarget(target, button) {
    target.insertAdjacentElement('beforebegin', button);
  }

  /** Создаёт и вставляет fallback-плашку сверху страницы с кнопкой внутри. */
  function insertFallbackBar(button) {
    const bar = document.createElement('div');
    bar.id = FALLBACK_BAR_ID;
    bar.className = 'kp-go-smotret-fallback-bar';
    bar.appendChild(button);
    document.body.insertBefore(bar, document.body.firstChild);
  }

  /**
   * Основная функция рендера: решает, нужно ли показывать кнопку на
   * текущей странице, и либо вставляет её (если ещё не вставлена или
   * сменился фильм/сериал), либо убирает, если страница больше не
   * является карточкой фильма/сериала.
   */
  function renderButtonIfNeeded() {
    const cardInfo = detectCardPage();

    if (!cardInfo) {
      // Ушли со страницы карточки — убираем кнопку, если она была.
      if (lastRenderedKey !== null) {
        removeExistingButton();
        lastRenderedKey = null;
      }
      return;
    }

    const key = `${cardInfo.type}:${cardInfo.id}`;
    const existingButton = document.getElementById(BUTTON_ID);

    if (existingButton && key === lastRenderedKey && existingButton.isConnected) {
      // Кнопка уже на месте для этой же карточки — ничего не делаем.
      return;
    }

    // Либо кнопки нет, либо сменился ID карточки, либо кнопка «отвалилась»
    // из DOM из-за перерисовки SPA. Пересоздаём.
    removeExistingButton();

    const button = createButtonElement();
    const target = findInsertionTarget();

    if (target) {
      insertIntoTarget(target, button);
    } else {
      insertFallbackBar(button);
    }

    lastRenderedKey = key;
  }

  /** Небольшой дебаунс, чтобы не реагировать на каждую мелкую мутацию DOM. */
  function debounce(fn, delay) {
    let timerId = null;
    return (...args) => {
      if (timerId !== null) {
        clearTimeout(timerId);
      }
      timerId = setTimeout(() => fn(...args), delay);
    };
  }

  const debouncedRender = debounce(renderButtonIfNeeded, 150);

  /** Настраивает MutationObserver для отслеживания перерисовок SPA. */
  function setupMutationObserver() {
    if (currentObserver) {
      currentObserver.disconnect();
    }
    currentObserver = new MutationObserver(() => {
      debouncedRender();
    });
    currentObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });
  }

  /** Перехватывает pushState/replaceState, чтобы ловить SPA-навигацию. */
  function patchHistoryMethods() {
    const originalPushState = history.pushState;
    const originalReplaceState = history.replaceState;

    history.pushState = function (...args) {
      const result = originalPushState.apply(this, args);
      window.dispatchEvent(new Event('kp-go-smotret:locationchange'));
      return result;
    };

    history.replaceState = function (...args) {
      const result = originalReplaceState.apply(this, args);
      window.dispatchEvent(new Event('kp-go-smotret:locationchange'));
      return result;
    };

    window.addEventListener('popstate', () => {
      window.dispatchEvent(new Event('kp-go-smotret:locationchange'));
    });
  }

  function init() {
    patchHistoryMethods();

    window.addEventListener('kp-go-smotret:locationchange', debouncedRender);

    setupMutationObserver();

    // Первый рендер при загрузке страницы.
    renderButtonIfNeeded();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
