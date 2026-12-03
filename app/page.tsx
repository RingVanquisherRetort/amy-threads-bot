'use client';

const features = [
  { n: '01', title: 'Находит обсуждения', text: 'Находит открытые обсуждения по заданным темам и предлагает релевантные черновики ответов.' },
  { n: '02', title: 'Создаёт контент', text: 'Готовит публикации и ответы в голосе бренда, учитывая контекст и редакционные правила.' },
  { n: '03', title: 'Работает по расписанию', text: 'Формирует очередь контента и публикует через подключённые платформы с управляемыми ограничениями.' },
  { n: '04', title: 'Помогает понять аудиторию', text: 'Анализирует комментарии и помогает выявлять вопросы и интересы читателей.' },
];

const useCases = [
  'Авторы личных блогов',
  'Эксперты и создатели контента',
  'SMM-специалисты',
  'Небольшие бренды и медиа',
];

export default function Home() {
  return (
    <main className="site-shell">
      <nav className="nav wrap">
        <a className="brand" href="#" aria-label="Охватыч — главная"><span className="brand-mark">О</span><span>Охватыч</span></a>
        <div className="nav-links"><a href="#platform">Платформа</a><a href="#how">Как работает</a><a href="#business">Для авторов</a></div>
        <a className="nav-cta" href="#contact">О пилоте <span>↗</span></a>
      </nav>

      <section className="hero wrap">
        <div className="hero-copy">
          <div className="eyebrow"><i /> ИИ-РЕДАКТОР ДЛЯ THREADS</div>
          <h1>Твой голос.<br/><em>Твой блог.</em><br/>Рутина на Охватыче.</h1>
          <p className="hero-lead">Охватыч готовит публикации в твоём стиле, помогает находить обсуждения и предлагает ответы. Решение о публикации остаётся за тобой.</p>
          <div className="hero-actions"><a className="button button-primary" href="#contact">О пилоте <span>↗</span></a><a className="text-link" href="#platform">Изучить возможности <span>↓</span></a></div>
          <div className="hero-note"><span className="pulse" /> Готовим закрытый пилот для авторов Threads</div>
        </div>
        <div className="hero-visual" aria-label="Схема работы Охватыч">
          <div className="visual-glow" />
          <div className="orbit orbit-one" /><div className="orbit orbit-two" />
          <div className="core"><span className="core-symbol">О.</span><small>ОХВАТЫЧ</small><b>AI CORE</b></div>
          <div className="node node-top"><span>⌕</span><div><b>Поиск</b><small>сигналы и аудитория</small></div></div>
          <div className="node node-right"><span>✳</span><div><b>Контент</b><small>посты и ответы</small></div></div>
          <div className="node node-bottom"><span>↗</span><div><b>Результат</b><small>обратная связь</small></div></div>
          <div className="visual-caption">ОТ ИДЕИ ДО ПУБЛИКАЦИИ</div>
        </div>
      </section>

      <section className="trust-strip"><div className="wrap strip-inner"><span>ОДНА СИСТЕМА</span><b>Поиск</b><i>✳</i><b>Контент</b><i>✳</i><b>Коммуникация</b><i>✳</i><b>Аналитика</b></div></section>

      <section className="section wrap" id="platform">
        <div className="section-heading"><div><div className="eyebrow">ВОЗМОЖНОСТИ</div><h2>Не просто генерирует.<br/><em>Доводит до действия.</em></h2></div><p>Охватыч объединяет контент, расписание и общение с аудиторией в редакционный процесс.</p></div>
        <div className="feature-grid">{features.map((f) => <article className="feature-card" key={f.n}><div className="feature-top"><span>{f.n}</span><b>↗</b></div><h3>{f.title}</h3><p>{f.text}</p></article>)}</div>
      </section>

      <section className="dark-section" id="how"><div className="wrap process-wrap">
        <div className="eyebrow light">ПОНЯТНЫЙ ПРОЦЕСС</div><h2>От идеи<br/>до <em>готовой публикации.</em></h2>
        <div className="process-grid"><div><span>01 / НАСТРОЙКА</span><h3>Понимаем задачу</h3><p>Определяем аудиторию, тематику и авторский голос.</p></div><div><span>02 / ЗАПУСК</span><h3>Подключаем процессы</h3><p>Настраиваем поиск, контент, очередь публикаций и уведомления.</p></div><div><span>03 / ОПТИМИЗАЦИЯ</span><h3>Смотрим на цифры</h3><p>Разбираем обратную связь и проверяем редакционные гипотезы.</p></div></div>
      </div></section>

      <section className="section wrap business-section" id="business">
        <div className="eyebrow">ГДЕ ПРИМЕНЯТЬ</div><h2>Для тех, кто<br/><em>ведёт свои соцсети.</em></h2>
        <div className="usecase-list">{useCases.map((u,i)=><div className="usecase" key={u}><span>0{i+1}</span><b>{u}</b><i>↗</i></div>)}</div>
        <p className="fine-print">Сценарии и доступные интеграции зависят от площадок, разрешений аккаунтов и задач проекта. Возможности, которые ещё не запущены, не выдаём за готовый функционал.</p>
      </section>

      <section className="contact-section" id="contact"><div className="wrap contact-inner"><div><div className="eyebrow light">ПЕРВЫЙ ШАГ</div><h2>Начнём с<br/><em>закрытого пилота.</em></h2><p>Охватыч пока готовится к тестированию с авторами. Публичный приём заявок ещё не открыт.</p></div><span className="button button-light">Набор ещё не открыт</span></div></section>

      <footer className="footer wrap"><a className="brand" href="#"><span className="brand-mark">О</span><span>Охватыч</span></a><span>ИИ-редактор для авторов.</span><span>© 2026 Охватыч</span></footer>


    </main>
  );
}
