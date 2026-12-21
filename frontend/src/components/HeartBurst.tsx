import { Icon } from './Icons';

export function HeartBurst({ triggerId }: { triggerId: number }) {
  if (triggerId <= 0) return null;
  return (
    <div key={triggerId} className="big" aria-hidden="true">
      <Icon name="heart" />
    </div>
  );
}
