import React, { useState, useEffect, useRef } from 'react';
import { User, Lock, AlertTriangle, ArrowRight, Play } from 'lucide-react';

const LoginForm = ({ onLogin }) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  
  // Ref agar saat tombol 'Login' di navbar diklik, kursor langsung ke input ini
  const usernameRef = useRef(null);
  
  // Expose focus method agar bisa dipanggil parent
  useEffect(() => {
    const handleFocus = () => usernameRef.current?.focus();
    window.addEventListener('focus-login', handleFocus);
    return () => window.removeEventListener('focus-login', handleFocus);
  }, []);

  const handleLogin = async (e) => {
    if (e) e.preventDefault();
    setIsLoading(true);
    setError('');
    
    try {
      const res = await fetch(`${window.location.origin}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      
      const data = await res.json();
      
      if (res.ok && data.success) {
        onLogin(data.user);
      } else {
        setError(data.error || 'Username atau Password salah!');
        setIsLoading(false);
      }
    } catch (err) {
      setError('Gagal menghubungkan ke server.');
      setIsLoading(false);
    }
  };

  const handleQuickLogin = () => {
    setUsername('superadmin');
    setPassword('superadmin123');
    // Login will trigger on state change via manual submit if needed, 
    // but here we just pre-fill for user convenience.
  };

  return (
    <div className="bg-slate-800 border border-slate-700 p-8 rounded-3xl shadow-2xl shadow-black/50 relative overflow-hidden group">
      <div className="absolute top-0 right-0 p-32 bg-cyan-500/10 rounded-full blur-3xl -mr-16 -mt-16 group-hover:bg-cyan-500/20 transition-all duration-1000"></div>
      
      <div className="relative z-10">
        <h2 className="text-2xl font-bold mb-2 text-white">Secure Login</h2>
        <p className="text-slate-400 text-sm mb-6">Masuk dengan kredensial administrator Anda.</p>
        
        <form onSubmit={handleLogin} className="space-y-4">
          <div className="space-y-1">
            <label className="text-xs font-semibold uppercase text-slate-500">Username</label>
            <div className="relative">
              <User className="absolute left-3 top-3 w-5 h-5 text-slate-400" />
              <input 
                ref={usernameRef}
                type="text" 
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="w-full bg-slate-900 border border-slate-700 rounded-xl py-3 pl-10 pr-4 focus:ring-2 focus:ring-cyan-500 focus:border-transparent outline-none transition-all placeholder-slate-600 text-white"
                placeholder="admin"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-xs font-semibold uppercase text-slate-500">Password</label>
            <div className="relative">
              <Lock className="absolute left-3 top-3 w-5 h-5 text-slate-400" />
              <input 
                type="password" 
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full bg-slate-900 border border-slate-700 rounded-xl py-3 pl-10 pr-4 focus:ring-2 focus:ring-cyan-500 focus:border-transparent outline-none transition-all placeholder-slate-600 text-white"
                placeholder="••••••••"
              />
            </div>
          </div>

          {error && (
            <div className="bg-red-500/10 border border-red-500/20 text-red-400 text-xs p-3 rounded-lg flex items-center animate-pulse">
              <AlertTriangle className="w-4 h-4 mr-2" />
              {error}
            </div>
          )}

          <div className="pt-2 space-y-3">
            <button 
              type="submit" 
              disabled={isLoading}
              className="w-full bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white font-bold py-3.5 rounded-xl shadow-lg shadow-cyan-500/20 transition-all transform hover:scale-[1.02] flex items-center justify-center"
            >
              {isLoading ? (
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
              ) : (
                <>
                  Access Dashboard <ArrowRight className="ml-2 w-4 h-4" />
                </>
              )}
            </button>

            <button 
              type="button"
              onClick={handleQuickLogin}
              disabled={isLoading}
              className="w-full bg-slate-700 hover:bg-slate-600 text-slate-300 font-semibold py-3 rounded-xl transition-all text-xs flex items-center justify-center border border-slate-600"
            >
              <Play className="w-3 h-3 mr-2" /> Quick Demo (Auto-Fill)
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default LoginForm;
