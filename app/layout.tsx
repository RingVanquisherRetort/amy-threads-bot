import './globals.css';

export const metadata = {
  title: 'Охватыч — ИИ-редактор для Threads',
  description: 'Охватыч помогает авторам готовить контент, планировать публикации и работать с обсуждениями в Threads.',
  metadataBase: new URL('https://amy-threads-bot.vercel.app'),
  openGraph: {
    title: 'Охватыч — ИИ-редактор для Threads',
    description: 'Контент в твоём стиле, публикации по расписанию и обсуждения под твоим контролем.',
    type: 'website',
    locale: 'ru_RU',
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ru">
      <body>{children}</body>
    </html>
  );
}
