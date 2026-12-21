import type { CSSProperties } from 'react';
import { Icon, type IconName } from './Icons';

interface GlassButtonProps {
  icon: IconName;
  label: string;
  onClick: () => void;
  className?: string;
  style?: CSSProperties;
  hidden?: boolean;
  disabled?: boolean;
}

export function GlassButton({
  icon,
  label,
  onClick,
  className = '',
  style,
  hidden,
  disabled,
}: GlassButtonProps) {
  return (
    <button
      type="button"
      className={`ic g ${className}`.trim()}
      aria-label={label}
      onClick={onClick}
      style={style}
      hidden={hidden}
      disabled={disabled}
    >
      <Icon name={icon} />
    </button>
  );
}
