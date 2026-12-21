import { useState, type FormEvent } from 'react';
import { useToast } from '../hooks/useToast';
import { isSupabaseConfigured, supabase } from '../lib/supabase';

type AuthMode = 'login' | 'register' | 'reset';

interface VisitorAuthModalProps {
  open: boolean;
  reason?: string;
  onClose: () => void;
  onAuthenticated: () => void;
}

/**
 * Modal de cuenta única global para visitantes (Supabase Auth):
 * - Registro con nombre, correo y contraseña + verificación de correo
 * - Inicio de sesión
 * - Recuperación de contraseña
 */
export function VisitorAuthModal({
  open,
  reason,
  onClose,
  onAuthenticated,
}: VisitorAuthModalProps) {
  const { showToast } = useToast();
  const [mode, setMode] = useState<AuthMode>('login');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  if (!open) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!isSupabaseConfigured || !supabase) {
      showToast('Supabase Auth no está configurado.');
      return;
    }

    const cleanEmail = email.trim();
    setSubmitting(true);
    setInfoMessage(null);
    try {
      if (mode === 'login') {
        const { error } = await supabase.auth.signInWithPassword({
          email: cleanEmail,
          password,
        });
        if (error) {
          showToast(error.message);
          return;
        }
        showToast('Sesión iniciada');
        onAuthenticated();
        onClose();
      } else if (mode === 'register') {
        const cleanName = fullName.trim();
        if (!cleanName) {
          showToast('Ingresa tu nombre');
          return;
        }
        const { data, error } = await supabase.auth.signUp({
          email: cleanEmail,
          password,
          options: {
            data: { full_name: cleanName, role: 'visitor' },
            emailRedirectTo: window.location.href,
          },
        });
        if (error) {
          showToast(error.message);
          return;
        }
        if (data.session) {
          showToast('Cuenta creada e iniciada');
          onAuthenticated();
          onClose();
        } else {
          setInfoMessage(
            'Te enviamos un correo de verificación. Confirma tu correo y vuelve a iniciar sesión para guardar favoritos y descargar.'
          );
          setMode('login');
        }
      } else {
        const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
          redirectTo: `${window.location.origin}/account`,
        });
        if (error) {
          showToast(error.message);
          return;
        }
        setInfoMessage('Te enviamos un enlace para restablecer tu contraseña.');
        setMode('login');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-sheet"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
          <h1 style={{ fontSize: 22 }}>
            {mode === 'login'
              ? 'Tu cuenta AGENTX'
              : mode === 'register'
                ? 'Crear cuenta gratuita'
                : 'Recuperar contraseña'}
          </h1>
          <button type="button" className="chip-btn" onClick={onClose}>
            Cerrar
          </button>
        </div>

        <p className="muted" style={{ marginTop: 6 }}>
          {reason ||
            'Usa una sola cuenta en todas las galerías de AGENTX Gallery para guardar tus Me gusta y descargar tus fotografías.'}
        </p>

        {infoMessage && (
          <div className="list" style={{ padding: 12, marginTop: 10, fontSize: 13 }}>
            {infoMessage}
          </div>
        )}

        <div className="seg" style={{ marginTop: 12 }}>
          <button type="button" className={mode === 'login' ? 'on' : ''} onClick={() => setMode('login')}>
            Iniciar sesión
          </button>
          <button
            type="button"
            className={mode === 'register' ? 'on' : ''}
            onClick={() => setMode('register')}
          >
            Registrarse
          </button>
        </div>

        {mode === 'register' && (
          <input
            type="text"
            className="pill"
            placeholder="Tu nombre completo"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            required
            autoComplete="name"
          />
        )}

        <input
          type="email"
          placeholder="Correo electrónico"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          autoComplete="email"
        />

        {mode !== 'reset' && (
          <input
            type="password"
            placeholder={mode === 'register' ? 'Contraseña (mínimo 6 caracteres)' : 'Contraseña'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={6}
            autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
          />
        )}

        <button type="submit" className="main" disabled={submitting}>
          {submitting
            ? 'Procesando...'
            : mode === 'login'
              ? 'Entrar'
              : mode === 'register'
                ? 'Crear mi cuenta'
                : 'Enviar enlace de recuperación'}
        </button>

        {mode === 'login' && (
          <button
            type="button"
            style={{ display: 'block', margin: '12px auto 0', fontSize: 13, color: 'var(--mut)' }}
            onClick={() => setMode('reset')}
          >
            ¿Olvidaste tu contraseña?
          </button>
        )}
      </form>
    </div>
  );
}
