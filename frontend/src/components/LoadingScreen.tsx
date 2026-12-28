import { useEffect, useState } from 'react';
import { useSettingsStore } from '../stores/settingsStore';

interface LoadingScreenProps {
  isVisible: boolean;
  filesLoaded?: number;
  totalFiles?: number;
}

function LoadingScreen({ isVisible, filesLoaded, totalFiles }: LoadingScreenProps) {
  const [dots, setDots] = useState('');
  const [isExiting, setIsExiting] = useState(false);
  const [shouldRender, setShouldRender] = useState(isVisible);
  const theme = useSettingsStore((state) => state.theme);
  const layout = useSettingsStore((state) => state.layout);

  useEffect(() => {
    if (!isVisible) return;

    const interval = setInterval(() => {
      setDots(prev => {
        if (prev === '...') return '';
        return prev + '.';
      });
    }, 500);

    return () => clearInterval(interval);
  }, [isVisible]);

  // Handle fade out animation
  useEffect(() => {
    if (isVisible) {
      setShouldRender(true);
      setIsExiting(false);
    } else if (shouldRender) {
      setIsExiting(true);
      const timeout = setTimeout(() => {
        setShouldRender(false);
      }, 600); // Match fadeOut animation duration
      return () => clearTimeout(timeout);
    }
  }, [isVisible, shouldRender]);

  if (!shouldRender) return null;

  const progress = totalFiles && filesLoaded ? (filesLoaded / totalFiles) * 100 : 0;

  return (
    <div
      data-theme={theme}
      data-layout={layout}
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 9999,
        animation: isExiting ? 'fadeOut 0.6s ease-out forwards' : 'fadeIn 0.3s ease-in-out',
        background: 'var(--bg)',
        color: 'var(--text)'
      }}
    >
      <div style={{
        position: 'relative',
        zIndex: 1,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        padding: '40px'
      }}>
        <div style={{
          fontSize: '16px',
          fontWeight: 600,
          marginBottom: '20px',
        }}>
          {totalFiles ? `Loading files... (${filesLoaded}/${totalFiles})` : `Loading project${dots}`}
        </div>

        <div style={{
          width: '200px',
          height: '4px',
          backgroundColor: 'var(--surface)',
          borderRadius: layout === 'rounded' ? '4px' : '0px',
          overflow: 'hidden',
          position: 'relative',
        }}>
          <div style={{
            position: 'absolute',
            top: 0,
            left: 0,
            height: '100%',
            width: `${progress}%`,
            background: 'var(--accent)',
            transition: 'width 0.5s ease-in-out',
            borderRadius: layout === 'rounded' ? '4px' : '0px',
          }} />
        </div>
      </div>

      <style>{`
        @keyframes fadeIn {
          from {
            opacity: 0;
            transform: scale(0.95);
          }
          to {
            opacity: 1;
            transform: scale(1);
          }
        }

        @keyframes fadeOut {
          from {
            opacity: 1;
            transform: scale(1);
          }
          to {
            opacity: 0;
            transform: scale(0.95);
          }
        }
      `}</style>
    </div>
  );
}

export default LoadingScreen;
