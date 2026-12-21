import { Icon } from './Icons';

interface FloatingTabBarProps {
  activeTab: 'mosaic' | 'favs';
  allowFavorites: boolean;
  hasPhotos: boolean;
  onSelectMosaic: () => void;
  onOpenViewer: () => void;
  onSelectFavs: () => void;
}

export function FloatingTabBar({
  activeTab,
  allowFavorites,
  hasPhotos,
  onSelectMosaic,
  onOpenViewer,
  onSelectFavs,
}: FloatingTabBarProps) {
  return (
    <div className="bar bt">
      <nav className="tabs g" aria-label="Navegación de galería">
        <button
          type="button"
          className={activeTab === 'mosaic' ? 'on' : ''}
          onClick={onSelectMosaic}
        >
          <Icon name="grid" />
          Mosaico
        </button>
        <button type="button" disabled={!hasPhotos} onClick={onOpenViewer}>
          <Icon name="view" />
          Visor
        </button>
        {allowFavorites && (
          <button
            type="button"
            className={activeTab === 'favs' ? 'on' : ''}
            onClick={onSelectFavs}
          >
            <Icon name="heart" />
            Favoritas
          </button>
        )}
      </nav>
    </div>
  );
}
