import React, { useState, useEffect } from 'react';
import { 
  Network, LogOut, LayoutDashboard, Activity, Zap, Server, BarChart3, 
  Menu, ChevronLeft, ChevronRight, ChevronDown, ChevronUp, Circle, Settings as SettingsIcon, MapPin, User
} from 'lucide-react';

// Import semua modul komponen
import LandingPage from './pages/LandingPage';
import Dashboard from './pages/Dashboard';
import MonitoringModule from './modules/MonitoringModule';
import ProvisioningModule from './modules/ProvisioningModule';
import ManagementModule from './modules/ManagementModule'; 
import SnmpModule from './modules/SnmpModule';
import SettingsModule from './modules/SettingsModule';
import MappingModule from './modules/MappingModule'; 
import UserManagementModule from './modules/UserManagementModule'; 
import { BRAND_NAME, APP_VERSION } from './utils/constants';

const App = () => {
  // --- STATE APLIKASI ---
  const [view, setView] = useState('landing');
  const [user, setUser] = useState(null);
  const [history, setHistory] = useState([]);
  
  // UI State
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [openSubmenu, setOpenSubmenu] = useState(''); 
  
  // Tab State untuk Modul (Shared antara Desktop & Mobile)
  const [managementTab, setManagementTab] = useState('olt_status');
  const [provTab, setProvTab] = useState('direct');

  // Config State
  const [apiConfig, setApiConfig] = useState({ url: window.location.origin });
  const [oltCreds, setOltCreds] = useState({ ip: '136.1.1.100', port: '23', username: 'zte', password: 'zte' });
  
  const [provConfig, setProvConfig] = useState({ 
      rack:'1', shelf:'1', slot:'1', port:'1', onuIndex:'1', 
      sn:'', name:'', desc:'', 
      vlanService:'100', vlanMgmt:'', 
      onuType:'ZTE-F609', tcont:'1', gemport:'1', authMode:'sn', servicePortId: '1' 
  });
  const [bulkProvData, setBulkProvData] = useState([]);
  const [appApiKey, setAppApiKey] = useState('');

  // --- INITIAL LOAD ---
  useEffect(() => {
     try {
         const savedUrl = localStorage.getItem('zte_api_url');
         if(savedUrl) setApiConfig({url:savedUrl});
         else if(window.location.hostname !== 'localhost') setApiConfig({url: window.location.origin});

         const savedUser = localStorage.getItem('zte_user_session');
         if (savedUser) {
             const parsedUser = JSON.parse(savedUser);
             if (parsedUser && parsedUser.username) {
                 setUser(parsedUser);
                 setView('dashboard');
             } else {
                 localStorage.removeItem('zte_user_session');
             }
         }
     } catch (e) {
         console.error("Gagal inisialisasi sesi:", e);
         localStorage.removeItem('zte_user_session');
     }
     loadAppSettings();
  }, []);

  const loadAppSettings = async () => {
      try {
          const backendUrl = apiConfig.url.replace(/\/$/, "");
          const res = await fetch(`${backendUrl}/settings`);
          const data = await res.json();
          if (data && data.provisioning_api_key) {
              setAppApiKey(data.provisioning_api_key);
          }
      } catch (e) { console.error("Gagal load settings:", e); }
  };

  // Load History
  const loadHistoryFromDB = async () => {
      try {
          const backendUrl = apiConfig.url.replace(/\/$/, "");
          const res = await fetch(`${backendUrl}/history`);
          const data = await res.json();
          if (Array.isArray(data)) setHistory(data);
      } catch (error) { console.error("Gagal load history:", error); }
  };

  useEffect(() => { if (user && view === 'dashboard') loadHistoryFromDB(); }, [user, view]);

  // Handlers
  const handleLogin = (u) => { setUser(u); setView('dashboard'); localStorage.setItem('zte_user_session', JSON.stringify(u)); };
  const handleLogout = () => { setUser(null); setView('landing'); localStorage.removeItem('zte_user_session'); };

  const handleProvisionFromMonitor = (d) => {
     setProvConfig(prev => ({...prev, rack:d.rack, shelf:d.shelf, slot:d.slot, port:d.port, onuIndex:d.index, sn:d.sn}));
     setBulkProvData([]); setView('provisioning'); setProvTab('direct'); setOpenSubmenu('provisioning');
  };
  const handleBulkProvisionFromMonitor = (items) => {
      setBulkProvData(items); setView('provisioning'); setProvTab('direct'); setOpenSubmenu('provisioning');
  };

  // --- KONFIGURASI MENU ---
  
  // 1. Menu Lengkap untuk Desktop Sidebar
  // --- KONFIGURASI MENU ---
  const desktopMenuItems = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'monitor', label: 'Monitor', icon: Activity },
    { id: 'maps', label: 'GIS Maps', icon: MapPin },
    { 
      id: 'provisioning', label: 'Provisioning', icon: Zap,
      subItems: [ 
        { id: 'direct', label: 'Eksekusi Langsung' },
        { id: 'generator', label: 'Script Generator' },
        { id: 'tools', label: 'Tools (VLAN/Profile)' },
        { id: 'history', label: 'Riwayat' }
      ]
    },
    { 
      id: 'management', label: 'Management', icon: Server,
      subItems: [
        { id: 'olt_status', label: 'Status OLT' },
        { id: 'vlan_manager', label: 'VLAN Manager' }, // <-- MENU BARU
        { id: 'onu_config', label: 'Lihat Config ONU' },
        { id: 'backup', label: 'Backup Config' }, 
        { id: 'wan_edit', label: 'Edit WAN' },
        { id: 'wifi_edit', label: 'Edit WiFi' }
      ]
    },
    { id: 'snmp', label: 'Traffic', icon: BarChart3 },
    { id: 'users', label: 'Manajemen User', icon: User, roles: ['Superadmin'] },
    { id: 'settings', label: 'Settings', icon: SettingsIcon, roles: ['Superadmin'] },
  ];

  // 1b. Filter Menu based on Role
  const filteredMenuItems = desktopMenuItems.filter(item => {
    if (!item.roles) return true;
    return item.roles.includes(user?.role);
  });

  // 2. Menu Simpel untuk Mobile Bottom Bar (Cuma 4)
  const mobileBottomItems = [
    { id: 'dashboard', label: 'Home', icon: LayoutDashboard },
    { id: 'monitor', label: 'Monitor', icon: Activity },
    { id: 'provisioning', label: 'Provision', icon: Zap },
    { id: 'settings', label: 'Settings', icon: SettingsIcon, roles: ['Superadmin'] }, 
  ].filter(item => {
    if (!item.roles) return true;
    return item.roles.includes(user?.role);
  });

  // Helper Switch Tab Desktop
  const handleMenuClick = (item) => {
    if (item.subItems) {
      if (isSidebarCollapsed) setIsSidebarCollapsed(false);
      setOpenSubmenu(openSubmenu === item.id ? '' : item.id);
    } else {
      setView(item.id);
    }
  };

  const handleSubMenuClick = (parentId, subId) => {
    setView(parentId);
    if (parentId === 'management') setManagementTab(subId);
    if (parentId === 'provisioning') setProvTab(subId);
  };

  if(view === 'landing') return <LandingPage onLogin={handleLogin} />;

  return (
    <div className="flex h-screen bg-slate-50 font-sans text-slate-800 overflow-hidden">
      
      {/* === DESKTOP SIDEBAR === */}
      <aside className={`hidden md:flex flex-col bg-white border-r border-slate-200 shadow-sm z-20 transition-all duration-300 ease-in-out ${isSidebarCollapsed ? 'w-20' : 'w-64'}`}>
        <div className="h-16 flex items-center justify-between px-4 border-b border-slate-100">
           {!isSidebarCollapsed && <div className="flex items-center"><div className="bg-blue-600 p-1.5 rounded-lg mr-2"><Network className="w-5 h-5 text-white"/></div><span className="font-bold text-lg tracking-tight text-slate-800">MediaTech</span></div>}
           {isSidebarCollapsed && <div className="mx-auto bg-blue-600 p-2 rounded-lg"><Network className="w-5 h-5 text-white"/></div>}
           {!isSidebarCollapsed && <button onClick={() => setIsSidebarCollapsed(!isSidebarCollapsed)} className="p-1 hover:bg-slate-100 rounded text-slate-400"><ChevronLeft className="w-5 h-5"/></button>}
        </div>
        {isSidebarCollapsed && <div className="flex justify-center py-2"><button onClick={() => setIsSidebarCollapsed(false)} className="p-1 hover:bg-slate-100 rounded text-slate-400"><ChevronRight className="w-5 h-5"/></button></div>}
        
        <div className="flex-1 overflow-y-auto py-4 px-3 space-y-1 custom-scrollbar">
           {filteredMenuItems.map((item) => (
             <div key={item.id}>
               <button onClick={() => handleMenuClick(item)} className={`w-full flex items-center px-3 py-3 rounded-xl transition-all ${view === item.id ? 'bg-blue-50 text-blue-600 font-bold shadow-sm' : 'text-slate-500 hover:bg-slate-50 hover:text-slate-700'} ${isSidebarCollapsed ? 'justify-center' : 'justify-between'}`} title={isSidebarCollapsed ? item.label : ''}>
                  <div className="flex items-center"><item.icon className={`w-5 h-5 ${isSidebarCollapsed ? '' : 'mr-3'} ${view === item.id ? 'text-blue-600' : 'text-slate-400'}`}/>{!isSidebarCollapsed && <span>{item.label}</span>}</div>
                  {!isSidebarCollapsed && item.subItems && (openSubmenu === item.id ? <ChevronUp className="w-4 h-4 text-slate-400"/> : <ChevronDown className="w-4 h-4 text-slate-400"/>)}
               </button>
               {!isSidebarCollapsed && item.subItems && openSubmenu === item.id && (
                 <div className="ml-4 mt-1 space-y-1 border-l-2 border-slate-100 pl-2 animate-fadeIn">
                   {item.subItems.map(sub => { 
                       const isActive = (item.id === 'management' && managementTab === sub.id) || (item.id === 'provisioning' && provTab === sub.id); 
                       return (<button key={sub.id} onClick={() => handleSubMenuClick(item.id, sub.id)} className={`w-full text-left px-3 py-2 text-sm rounded-lg flex items-center transition-colors ${isActive ? 'text-blue-600 font-medium bg-blue-50/50' : 'text-slate-500 hover:text-slate-800 hover:bg-slate-50'}`}><Circle className={`w-2 h-2 mr-2 ${isActive ? 'fill-blue-600 text-blue-600' : 'text-slate-300'}`}/> {sub.label}</button>) 
                   })}
                 </div>
               )}
             </div>
           ))}
        </div>
        <div className="p-4 border-t border-slate-100"><div className={`bg-slate-50 rounded-xl p-3 flex items-center ${isSidebarCollapsed ? 'justify-center' : 'justify-between'}`}>{!isSidebarCollapsed && <div className="overflow-hidden"><div className="text-xs font-bold text-slate-700 truncate">{user?.username}</div><div className="text-[10px] text-slate-400 truncate">{user?.role}</div></div>}<button onClick={handleLogout} className="p-2 bg-white rounded-lg shadow-sm hover:text-red-500 transition-colors" title="Logout"><LogOut className="w-4 h-4"/></button></div></div>
      </aside>

      {/* === MAIN CONTENT AREA === */}
      <div className="flex-1 flex flex-col min-w-0 h-full relative overflow-hidden">
         
         {/* MOBILE HEADER (Visible only on Mobile) */}
         <header className="md:hidden h-14 bg-white border-b border-slate-200 flex items-center justify-between px-4 z-20 shadow-sm">
             <div className="flex items-center">
               <div className="bg-blue-600 p-1.5 rounded-lg mr-2"><Network className="w-4 h-4 text-white"/></div>
               <span className="font-bold text-slate-800">MediaTech</span>
             </div>
             <button onClick={handleLogout} className="text-slate-400 hover:text-red-500">
                <LogOut className="w-5 h-5"/>
             </button>
         </header>

         {/* CONTENT SCROLLABLE */}
         <main className="flex-1 overflow-y-auto overflow-x-hidden p-3 md:p-8 pb-24 md:pb-8">
            <div className="max-w-6xl mx-auto">
              
              {/* --- MOBILE SUB-MENU TABS (PENGGANTI DROPDOWN) --- */}
              {/* Hanya muncul di Mobile (md:hidden) jika sedang di menu Provisioning */}
              {view === 'provisioning' && (
                <div className="md:hidden flex space-x-2 overflow-x-auto pb-2 mb-4 no-scrollbar">
                    {[
                        { id: 'direct', label: 'Eksekusi' },
                        { id: 'generator', label: 'Script' },
                        { id: 'tools', label: 'Tools' }
                    ].map(t => (
                        <button 
                            key={t.id} 
                            onClick={() => setProvTab(t.id)}
                            className={`px-4 py-2 rounded-full text-xs font-bold whitespace-nowrap shadow-sm transition-all ${provTab === t.id ? 'bg-blue-600 text-white' : 'bg-white text-slate-500 border border-slate-200'}`}
                        >
                            {t.label}
                        </button>
                    ))}
                </div>
              )}

              {/* Hanya muncul di Mobile jika sedang di menu Management */}
              {view === 'management' && (
                <div className="md:hidden flex space-x-2 overflow-x-auto pb-2 mb-4 no-scrollbar">
                    {[
                        { id: 'olt_status', label: 'Status' },
                        { id: 'onu_config', label: 'Config' },
                        { id: 'wan_edit', label: 'WAN' },
                        { id: 'wifi_edit', label: 'WiFi' }
                    ].map(t => (
                        <button 
                            key={t.id} 
                            onClick={() => setManagementTab(t.id)}
                            className={`px-4 py-2 rounded-full text-xs font-bold whitespace-nowrap shadow-sm transition-all ${managementTab === t.id ? 'bg-blue-600 text-white' : 'bg-white text-slate-500 border border-slate-200'}`}
                        >
                            {t.label}
                        </button>
                    ))}
                </div>
              )}

              {/* --- RENDER MODUL --- */}
              {view === 'dashboard' && <Dashboard user={user} onNavigate={setView} provisioningHistory={history} />}
              
              {view === 'monitor' && <MonitoringModule apiConfig={apiConfig} oltCreds={oltCreds} onProvisionRequest={handleProvisionFromMonitor} onBulkProvisionRequest={handleBulkProvisionFromMonitor} />}
              
              {view === 'maps' && <MappingModule apiConfig={apiConfig} />}
              
              {view === 'provisioning' && <ProvisioningModule config={provConfig} setConfig={setProvConfig} onSaveHistory={() => loadHistoryFromDB()} oltCreds={oltCreds} setOltCreds={setOltCreds} apiConfig={{...apiConfig, apiKey: appApiKey}} setApiConfig={setApiConfig} bulkData={bulkProvData} activeTab={provTab} provisioningHistory={history} />}
              
              {view === 'management' && <ManagementModule apiConfig={{...apiConfig, apiKey: appApiKey}} oltCreds={oltCreds} activeTab={managementTab} />}
              
              {view === 'snmp' && (typeof SnmpModule !== 'undefined' ? <SnmpModule apiConfig={apiConfig} oltCreds={oltCreds} /> : <div className="text-center p-10 text-slate-400">Modul SNMP belum diaktifkan</div>)}

              {view === 'users' && <UserManagementModule apiConfig={apiConfig} />}

              {view === 'settings' && <SettingsModule apiConfig={apiConfig} />}
            </div>
            
            {/* Footer Desktop */}
            <div className="hidden md:block mt-8 text-center text-xs text-slate-400 border-t border-slate-100 pt-4">
               {BRAND_NAME} OLT System {APP_VERSION}
            </div>
         </main>

         {/* === MOBILE BOTTOM NAVIGATION (Fixed Bottom) === */}
         <nav className="md:hidden fixed bottom-0 left-0 right-0 bg-white border-t border-slate-200 h-16 flex justify-around items-center z-30 pb-safe shadow-[0_-4px_6px_-1px_rgba(0,0,0,0.05)]">
            {mobileBottomItems.map((item) => (
               <button
                  key={item.id}
                  onClick={() => setView(item.id)}
                  className={`flex flex-col items-center justify-center w-full h-full space-y-1 ${
                     view === item.id ? 'text-blue-600' : 'text-slate-400 hover:text-slate-600'
                  }`}
               >
                  <item.icon className={`w-5 h-5 ${view === item.id ? 'fill-current opacity-20' : ''}`} strokeWidth={view === item.id ? 2.5 : 2} />
                  <span className="text-[10px] font-medium">{item.label}</span>
               </button>
            ))}
         </nav>

      </div>
    </div>
  );
};

export default App;