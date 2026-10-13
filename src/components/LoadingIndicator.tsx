import { useRadioStore } from '../lib/store';

export default function LoadingIndicator() {
  const { indexLoaded, indexError } = useRadioStore();
  if (indexLoaded) return null;

  return (
    <div className="absolute inset-0 flex items-center justify-center z-50" style={{ background: '#2b2b2b' }}>
      <div className="text-center px-6 max-w-sm">
        {indexError ? (
          <>
            <p className="text-white/90 text-base mb-3">{indexError}</p>
            <button
              onClick={() => window.location.reload()}
              className="px-4 py-2 rounded-md text-sm font-medium transition-colors"
              style={{
                background: 'var(--gr-accent)',
                color: '#111',
              }}
            >
              Retry
            </button>
          </>
        ) : (
          <>
            <div className="w-10 h-10 border-2 border-t-transparent rounded-full animate-spin mx-auto mb-3" style={{ borderColor: 'var(--gr-accent)', borderTopColor: 'transparent' }}></div>
            <p className="text-white/60 text-sm">Loading radio stations...</p>
          </>
        )}
      </div>
    </div>
  );
}
