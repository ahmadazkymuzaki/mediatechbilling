import React from 'react';
import { Network, Zap, Monitor, Server, LogIn } from 'lucide-react';
import LoginForm from '../components/LoginForm';
import { BRAND_NAME } from '../utils/constants';

const LandingPage = ({ onLogin }) => {
  const triggerFocus = () => {
    // Dispatch event custom agar input login fokus
    window.dispatchEvent(new Event('focus-login'));
  };

  return (
    <div className="min-h-screen bg-slate-900 text-white font-sans selection:bg-cyan-500 selection:text-white">
      {/* Navbar Landing */}
      <nav className="border-b border-white/10 backdrop-blur-md sticky top-0 z-50 bg-slate-900/80">
        <div className="max-w-7xl mx-auto px-6 h-20 flex items-center justify-between">
          <div className="flex items-center space-x-3">
            <div className="bg-gradient-to-br from-cyan-500 to-blue-600 p-2 rounded-lg shadow-lg shadow-cyan-500/20">
              <Network className="w-6 h-6 text-white" />
            </div>
            <div className="leading-tight">
              <h1 className="text-xl font-bold tracking-tight">{BRAND_NAME}</h1>
              <p className="text-[10px] text-slate-400 uppercase tracking-widest">OLT Management System</p>
            </div>
          </div>
          <div className="hidden md:flex items-center space-x-6 text-sm font-medium text-slate-300">
             <div className="px-3 py-1 bg-white/5 rounded border border-white/10 text-xs font-mono text-cyan-500 flex items-center">
              <div className="w-1.5 h-1.5 rounded-full bg-cyan-500 mr-2 animate-pulse"></div>Server: Online
            </div>
            <button 
              onClick={triggerFocus}
              className="bg-white/10 hover:bg-white/20 text-white px-5 py-2 rounded-lg text-sm font-bold transition-all flex items-center border border-white/10"
            >
              <LogIn className="w-4 h-4 mr-2" /> Login
            </button>
          </div>
        </div>
      </nav>

      {/* Hero Section */}
      <div className="max-w-7xl mx-auto px-6 py-12 lg:py-20 grid lg:grid-cols-2 gap-12 items-center">
        {/* Left Content */}
        <div className="space-y-8 animate-fadeIn">
          <div className="inline-flex items-center px-4 py-2 rounded-full bg-cyan-900/30 border border-cyan-500/30 text-cyan-400 text-sm font-medium">
            <Zap className="w-4 h-4 mr-2" />
            New: Auto-Discovery Feature Available
          </div>
          <h1 className="text-5xl lg:text-6xl font-bold leading-tight">
            Provisioning ONU <br />
            <span className="text-transparent bg-clip-text bg-gradient-to-r from-cyan-400 to-blue-500">
              Lebih Cepat & Akurat.
            </span>
          </h1>
          <p className="text-lg text-slate-400 max-w-xl leading-relaxed">
            Platform manajemen terpadu untuk OLT ZTE C300. Monitor jaringan, registrasi pelanggan, dan kelola konfigurasi VLAN dalam satu dashboard modern dari <strong>{BRAND_NAME}</strong>.
          </p>
          <div className="grid grid-cols-2 gap-6 pt-4">
            <div className="p-4 rounded-xl bg-white/5 border border-white/10 backdrop-blur hover:bg-white/10 transition-colors">
              <Monitor className="w-8 h-8 text-blue-400 mb-3" />
              <h3 className="font-bold mb-1">Real-time Monitor</h3>
              <p className="text-xs text-slate-400">Deteksi ONU uncfg secara otomatis via Telnet bridge.</p>
            </div>
            <div className="p-4 rounded-xl bg-white/5 border border-white/10 backdrop-blur hover:bg-white/10 transition-colors">
              <Server className="w-8 h-8 text-purple-400 mb-3" />
              <h3 className="font-bold mb-1">Auto Scripting</h3>
              <p className="text-xs text-slate-400">Generate command provisioning tanpa human-error.</p>
            </div>
          </div>
        </div>

        {/* Right Content */}
        <div className="lg:pl-12">
          {/* Memanggil Komponen Login Form */}
          <LoginForm onLogin={onLogin} />
          
          <div className="text-center mt-6 text-slate-500 text-xs">
            &copy; 2024 {BRAND_NAME}. All rights reserved.
          </div>
        </div>
      </div>
    </div>
  );
};

export default LandingPage;
