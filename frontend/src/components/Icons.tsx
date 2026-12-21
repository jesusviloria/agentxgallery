export type IconName = 'back' | 'heart' | 'down' | 'theme' | 'grid' | 'view' | 'fit';

const PATHS: Record<IconName, string> = {
  back: 'M15 5l-7 7 7 7',
  heart: 'M12 20s-8-4.8-8-11a4.5 4.5 0 018-2.8A4.5 4.5 0 0120 9c0 6.200-8 11-8 11z',
  down: 'M12 4v11m-5-4l5 5 5-5M5 20h14',
  theme: 'M12 3a9 9 0 100 18 9 9 0 000-18zm0 0v18M12 7l6 0M12 12h9M12 17h6',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  view: 'M6 3h12v18H6zM2 6v12M22 6v12',
  fit: 'M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5',
};

export function Icon({ name }: { name: IconName }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}
