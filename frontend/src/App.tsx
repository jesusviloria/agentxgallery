import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { ToastProvider } from './hooks/useToast';
import { AdminLoginPage } from './pages/AdminLoginPage';
import { AdminPanelPage } from './pages/AdminPanelPage';
import { HomePage } from './pages/HomePage';
import { PublicGalleryPage } from './pages/PublicGalleryPage';
import { SuperadminPage } from './pages/SuperadminPage';
import { VisitorAccountPage } from './pages/VisitorAccountPage';

export function App() {
  return (
    <ToastProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/account" element={<VisitorAccountPage />} />
          <Route path="/g/:token" element={<PublicGalleryPage />} />
          <Route path="/panel/login" element={<AdminLoginPage />} />
          <Route path="/panel/register" element={<AdminLoginPage />} />
          <Route path="/panel" element={<AdminPanelPage />} />
          <Route path="/panel/:galleryId" element={<AdminPanelPage />} />
          <Route path="/superadmin" element={<SuperadminPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </ToastProvider>
  );
}
