import React, { useState, useEffect } from 'react';
// PERBAIKAN: Menambahkan 'DownloadCloud' ke dalam daftar import
import { Server, Wifi, Globe, Activity, Eye, RefreshCw, Zap, Save, Trash2, DownloadCloud, Hash } from 'lucide-react';

const ManagementModule = ({ apiConfig, oltCreds, activeTab, onTabChange }) => {
  // Gunakan state internal jika tidak ada props (fallback), atau gunakan props jika ada
  const [internalTab, setInternalTab] = useState('olt_status');
  
  // Tentukan tab mana yang dipakai
  const currentTab = activeTab || internalTab;

  const handleTabChange = (tabId) => {
      if (onTabChange) onTabChange(tabId);
      else setInternalTab(tabId);
  };

  const [logs, setLogs] = useState('');
  const [loading, setLoading] = useState(false);
  
  // State Backup
  const [backups, setBackups] = useState([]);
  const [selectedBackupContent, setSelectedBackupContent] = useState('');

  // State untuk Form Config ONU
  const [targetOnu, setTargetOnu] = useState(''); 
  const [wanConfig, setWanConfig] = useState({ username: '', password: '', vlan: '' });
  const [wifiConfig, setWifiConfig] = useState({ ssid: '', password: '' });
  
  // State VLAN Manager
  const [vlanList, setVlanList] = useState([]);
  const [newVlanId, setNewVlanId] = useState('');
  const [vlanLoading, setVlanLoading] = useState(false);

  // Helper Auto-Format Interface
  const formatInterface = (input) => {
      let clean = input.trim();
      if (clean.startsWith('gpon-onu_')) return clean;
      if (/^\d+\/\d+\/\d+:\d+$/.test(clean)) return `gpon-onu_${clean}`;
      return clean;
  };

  const executeAction = async (endpoint, payload) => {
    if (!oltCreds.ip) return alert("IP OLT belum diset di pengaturan.");
    
    let finalPayload = { ...oltCreds, ...payload };
    if (finalPayload.interfaceName) {
        finalPayload.interfaceName = formatInterface(finalPayload.interfaceName);
    }

    setLoading(true);
    setLogs(`Processing command...`);
    const backendUrl = apiConfig.url.replace(/\/$/, "");
    
    try {
      const res = await fetch(`${backendUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(finalPayload)
      });
      const json = await res.json();
      
      if (json.success) {
        let cleanOutput = json.output || (json.logs ? json.logs.join('\n') : "Success");
        setLogs(cleanOutput);
        
        // Jika aksi adalah backup create, refresh list backup
        if (endpoint.includes('backup/create')) {
            loadBackups();
        }
      } else {
        setLogs("Error: " + json.error);
      }
    } catch (e) {
      setLogs("System Error: " + e.message);
    } finally {
      setLoading(false);
    }
  };

  // --- LOGIC BACKUP ---
  useEffect(() => {
      if (currentTab === 'backup') loadBackups();
  }, [currentTab]);

  const loadBackups = async () => {
      const backendUrl = apiConfig.url.replace(/\/$/, "");
      try {
          const res = await fetch(`${backendUrl}/olt/backups`);
          const data = await res.json();
          if (Array.isArray(data)) setBackups(data);
      } catch (e) { console.error(e); }
  };

  const viewBackup = async (id) => {
      const backendUrl = apiConfig.url.replace(/\/$/, "");
      try {
          setLoading(true);
          const res = await fetch(`${backendUrl}/olt/backup/view`, {
              method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({id})
          });
          const json = await res.json();
          if(json.success) setSelectedBackupContent(json.content);
      } catch(e) { alert("Gagal buka backup"); }
      finally { setLoading(false); }
  };

  const deleteBackup = async (id) => {
      if(!confirm("Hapus backup ini?")) return;
      const backendUrl = apiConfig.url.replace(/\/$/, "");
      await fetch(`${backendUrl}/olt/backup/delete`, {
          method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({id})
      });
      loadBackups();
  };

  const loadVlans = async () => {
      if (!oltCreds.ip) return;
      setVlanLoading(true);
      const backendUrl = apiConfig.url.replace(/\/$/, "");
      try {
          const res = await fetch(`${backendUrl}/olt/vlan/list`, {
              method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(oltCreds)
          });
          const json = await res.json();
          if (json.success) setVlanList(json.vlans || []);
      } catch(e) { console.error("Gagal load VLAN:", e); }
      finally { setVlanLoading(false); }
  };

  const createVlan = async () => {
      if (!newVlanId) return alert("Plih ID VLAN!");
      setLoading(true);
      await executeAction('/olt/vlan/create', { vlanId: newVlanId });
      setNewVlanId('');
      loadVlans();
  };

  const deleteVlan = async (id) => {
      if (!confirm(`Hapus VLAN ${id}?`)) return;
      setLoading(true);
      await executeAction('/olt/vlan/delete', { vlanId: id });
      loadVlans();
  };

  useEffect(() => {
    if (currentTab === 'vlan_manager') loadVlans();
  }, [currentTab]);

  return (
    <div className="animate-fadeIn max-w-5xl mx-auto">
        <div className="bg-white p-6 rounded-2xl shadow-sm border border-slate-200">
          
          {/* 1. STATUS OLT */}
          {currentTab === 'olt_status' && (
            <div>
              <h3 className="font-bold text-slate-800 mb-4 flex items-center text-lg border-b pb-2">
                <Activity className="w-5 h-5 mr-2 text-blue-600"/> Status Perangkat OLT
              </h3>
              <p className="text-sm text-slate-500 mb-6">
                Menampilkan informasi vital seperti penggunaan CPU, daftar kartu (Card), dan versi firmware yang berjalan.
              </p>
              <div className="flex gap-4">
                  <button onClick={() => executeAction('/olt/status', {})} disabled={loading} className="bg-blue-600 text-white px-5 py-2.5 rounded-xl text-sm font-bold shadow-lg shadow-blue-500/30 flex items-center hover:bg-blue-700 transition-all">
                    {loading ? <RefreshCw className="w-4 h-4 animate-spin mr-2"/> : <Zap className="w-4 h-4 mr-2"/>} Cek Status Sekarang
                  </button>
              </div>
            </div>
          )}

          {/* 2. LIHAT CONFIG ONU */}
          {currentTab === 'onu_config' && (
            <div>
              <h3 className="font-bold text-slate-800 mb-4 flex items-center text-lg border-b pb-2">
                <Eye className="w-5 h-5 mr-2 text-blue-600"/> Lihat Konfigurasi Berjalan
              </h3>
              <div className="flex gap-3 mb-6 items-end">
                <div className="flex-1 max-w-md">
                    <label className="text-xs font-bold text-slate-500 uppercase block mb-1">Target Interface</label>
                    <div className="relative">
                        <input value={targetOnu} onChange={(e) => setTargetOnu(e.target.value)} className="w-full p-2.5 border rounded-xl font-mono text-sm focus:ring-2 focus:ring-blue-500 outline-none" placeholder="Contoh: 1/2/9:3" />
                        <div className="text-[10px] text-slate-400 mt-1 absolute right-0 -bottom-5">*Otomatis menambahkan <b>gpon-onu_</b></div>
                    </div>
                </div>
                <button onClick={() => executeAction('/onu/config', { interfaceName: targetOnu })} disabled={loading || !targetOnu} className="bg-blue-600 text-white px-5 py-2.5 rounded-xl text-sm font-bold shadow hover:bg-blue-700 h-[42px]">
                  Lihat Config
                </button>
              </div>
            </div>
          )}

          {/* 3. BACKUP CONFIG (DIPERBAIKI) */}
          {currentTab === 'backup' && (
            <div>
              <h3 className="font-bold text-slate-800 mb-4 flex items-center text-lg border-b pb-2">
                <Save className="w-5 h-5 mr-2 text-blue-600"/> Backup Full Configuration
              </h3>
              
              <div className="flex justify-between items-center mb-6 bg-blue-50 p-4 rounded-xl border border-blue-100">
                  <p className="text-sm text-blue-800">
                      Mengambil <code>show running-config</code> dari OLT dan menyimpannya ke database server.
                  </p>
                  <button 
                    onClick={() => executeAction('/olt/backup/create', {})} 
                    disabled={loading} 
                    className="bg-blue-600 text-white px-5 py-2.5 rounded-xl text-sm font-bold shadow hover:bg-blue-700 flex items-center"
                  >
                    {loading ? <RefreshCw className="w-4 h-4 animate-spin mr-2"/> : <DownloadCloud className="w-4 h-4 mr-2"/>} 
                    Backup Sekarang
                  </button>
              </div>

              {/* List Backup */}
              <div className="border rounded-xl overflow-hidden mb-6">
                  <table className="w-full text-sm text-left">
                      <thead className="bg-slate-50 text-slate-600 border-b">
                          <tr>
                            <th className="p-3 pl-4">Tanggal Backup</th>
                            <th className="p-3">Nama File</th>
                            <th className="p-3">Ukuran</th>
                            <th className="p-3 text-right pr-4">Aksi</th>
                          </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                          {backups.length === 0 && (
                            <tr><td colSpan="4" className="p-8 text-center text-slate-400 italic">Belum ada file backup.</td></tr>
                          )}
                          {backups.map(b => (
                              <tr key={b.id} className="hover:bg-slate-50 transition-colors">
                                  <td className="p-3 pl-4 text-slate-700">{b.created_at}</td>
                                  <td className="p-3 font-mono text-xs text-blue-600">{b.filename}</td>
                                  <td className="p-3 text-slate-500">{(b.size / 1024).toFixed(1)} KB</td>
                                  <td className="p-3 text-right pr-4 flex justify-end gap-2">
                                      <button onClick={()=>viewBackup(b.id)} className="bg-white border border-slate-200 text-blue-600 hover:bg-blue-50 p-1.5 rounded-lg shadow-sm" title="Lihat Isi"><Eye className="w-4 h-4"/></button>
                                      <button onClick={()=>deleteBackup(b.id)} className="bg-white border border-slate-200 text-red-500 hover:bg-red-50 p-1.5 rounded-lg shadow-sm" title="Hapus"><Trash2 className="w-4 h-4"/></button>
                                  </td>
                              </tr>
                          ))}
                      </tbody>
                  </table>
              </div>

              {/* View Content Modal-like */}
              {selectedBackupContent && (
                  <div className="mt-6 border-t pt-4 animate-fadeIn">
                      <div className="flex justify-between mb-2 items-center">
                          <span className="text-xs font-bold text-slate-500 uppercase">Isi Konfigurasi (Read-Only)</span>
                          <button onClick={()=>setSelectedBackupContent('')} className="text-xs font-bold text-red-500 hover:underline">Tutup Preview</button>
                      </div>
                      <textarea 
                        readOnly 
                        value={selectedBackupContent} 
                        className="w-full h-96 p-4 bg-slate-900 text-green-400 font-mono text-xs rounded-xl focus:outline-none custom-scrollbar shadow-inner"
                      />
                  </div>
              )}
            </div>
          )}

          {/* 4. EDIT WAN */}
          {currentTab === 'wan_edit' && (
            <div>
              <h3 className="font-bold text-slate-800 mb-4 flex items-center text-lg border-b pb-2">
                <Globe className="w-5 h-5 mr-2 text-blue-600"/> Edit WAN (PPPoE)
              </h3>
              <div className="space-y-4 mb-6 max-w-lg">
                <div>
                    <label className="text-xs font-bold text-slate-500 uppercase block mb-1">Target Interface</label>
                    <input value={targetOnu} onChange={(e) => setTargetOnu(e.target.value)} className="w-full p-2.5 border rounded-xl font-mono text-sm" placeholder="Interface (ex: 1/2/9:3)" />
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                      <label className="text-xs font-bold text-slate-500 uppercase block mb-1">PPPoE Username</label>
                      <input value={wanConfig.username} onChange={(e) => setWanConfig({...wanConfig, username: e.target.value})} className="w-full p-2.5 border rounded-xl text-sm" placeholder="User ISP" />
                  </div>
                  <div>
                      <label className="text-xs font-bold text-slate-500 uppercase block mb-1">PPPoE Password</label>
                      <input value={wanConfig.password} onChange={(e) => setWanConfig({...wanConfig, password: e.target.value})} className="w-full p-2.5 border rounded-xl text-sm" placeholder="Password ISP" />
                  </div>
                </div>
                <div>
                    <label className="text-xs font-bold text-slate-500 uppercase block mb-1">VLAN Profile</label>
                    <input value={wanConfig.vlan} onChange={(e) => setWanConfig({...wanConfig, vlan: e.target.value})} className="w-full p-2.5 border rounded-xl text-sm" placeholder="VLAN Profile Name / ID" />
                </div>
                <button onClick={() => executeAction('/onu/wan', { interfaceName: targetOnu, wan: wanConfig })} disabled={loading || !targetOnu} className="w-full bg-green-600 text-white py-3 rounded-xl font-bold shadow-lg hover:bg-green-700 transition-all mt-2">
                  Simpan Konfigurasi WAN
                </button>
              </div>
            </div>
          )}

          {/* 5. EDIT WIFI */}
          {currentTab === 'wifi_edit' && (
            <div>
              <h3 className="font-bold text-slate-800 mb-4 flex items-center text-lg border-b pb-2">
                <Wifi className="w-5 h-5 mr-2 text-blue-600"/> Edit WiFi SSID
              </h3>
              <div className="space-y-4 mb-6 max-w-lg">
                <div>
                    <label className="text-xs font-bold text-slate-500 uppercase block mb-1">Target Interface</label>
                    <input value={targetOnu} onChange={(e) => setTargetOnu(e.target.value)} className="w-full p-2.5 border rounded-xl font-mono text-sm" placeholder="Interface (ex: 1/2/9:3)" />
                </div>
                <div>
                    <label className="text-xs font-bold text-slate-500 uppercase block mb-1">Nama WiFi (SSID)</label>
                    <input value={wifiConfig.ssid} onChange={(e) => setWifiConfig({...wifiConfig, ssid: e.target.value})} className="w-full p-2.5 border rounded-xl text-sm" placeholder="Contoh: MediaTech_WiFi" />
                </div>
                <div>
                    <label className="text-xs font-bold text-slate-500 uppercase block mb-1">Password WiFi</label>
                    <input value={wifiConfig.password} onChange={(e) => setWifiConfig({...wifiConfig, password: e.target.value})} className="w-full p-2.5 border rounded-xl text-sm" placeholder="Min. 8 Karakter" />
                </div>
                <button onClick={() => executeAction('/onu/wifi', { interfaceName: targetOnu, wifi: wifiConfig })} disabled={loading || !targetOnu} className="w-full bg-green-600 text-white py-3 rounded-xl font-bold shadow-lg hover:bg-green-700 transition-all mt-2">
                  Simpan Konfigurasi WiFi
                </button>
              </div>
            </div>
          )}

          {/* 6. VLAN MANAGER */}
          {currentTab === 'vlan_manager' && (
            <div>
              <h3 className="font-bold text-slate-800 mb-4 flex items-center text-lg border-b pb-2">
                <Hash className="w-5 h-5 mr-2 text-blue-600"/> VLAN Manager
              </h3>
              
              <div className="bg-slate-50 p-6 rounded-2xl border border-slate-200 mb-6">
                 <div className="flex gap-4 items-end max-w-md">
                    <div className="flex-1">
                        <label className="text-xs font-bold text-slate-500 uppercase block mb-1">Tambah VLAN Baru (ID)</label>
                        <input type="number" value={newVlanId} onChange={(e)=>setNewVlanId(e.target.value)} className="w-full p-2.5 border rounded-xl text-sm" placeholder="Contoh: 100" />
                    </div>
                    <button onClick={createVlan} disabled={loading || !newVlanId} className="bg-blue-600 text-white px-6 py-2.5 rounded-xl text-sm font-bold shadow hover:bg-blue-700 h-[42px]">
                        Tambah
                    </button>
                    <button onClick={loadVlans} className="bg-white border border-slate-200 p-2.5 rounded-xl hover:bg-slate-100" title="Refresh">
                        <RefreshCw className={`w-5 h-5 text-slate-600 ${vlanLoading ? 'animate-spin' : ''}`}/>
                    </button>
                 </div>
              </div>

              <div className="border rounded-xl overflow-hidden bg-white">
                 <table className="w-full text-sm text-left">
                    <thead className="bg-slate-50 text-slate-600 border-b">
                        <tr>
                            <th className="p-3 pl-4">ID VLAN</th>
                            <th className="p-3">Label Sistem</th>
                            <th className="p-3 text-right pr-4">Aksi</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                        {vlanList.length === 0 && (
                            <tr><td colSpan="3" className="p-8 text-center text-slate-400 italic font-medium">
                                {vlanLoading ? "Mengambil data..." : "Tidak ada VLAN ditemukan atau gagal fetch."}
                            </td></tr>
                        )}
                        {vlanList.map(v => (
                            <tr key={v.id} className="hover:bg-slate-50 transition-colors">
                                <td className="p-3 pl-4 font-bold text-slate-700">{v.id}</td>
                                <td className="p-3 font-mono text-xs text-blue-500">{v.name}</td>
                                <td className="p-3 text-right pr-4">
                                    <button onClick={()=>deleteVlan(v.id)} className="text-red-500 hover:bg-red-50 p-2 rounded-lg transition-colors" title="Hapus VLAN">
                                        <Trash2 className="w-4 h-4"/>
                                    </button>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                 </table>
              </div>
            </div>
          )}
          {currentTab !== 'backup' && (
            <div className="mt-8 pt-4 border-t border-slate-100">
              <div className="flex justify-between items-center mb-2">
                  <div className="text-xs font-bold text-slate-500 uppercase">System Log</div>
                  <div className="text-[10px] bg-slate-100 px-2 py-1 rounded text-slate-500">Real-time</div>
              </div>
              <div className="bg-slate-900 text-green-400 p-5 rounded-2xl font-mono text-xs h-72 overflow-auto custom-scrollbar whitespace-pre-wrap leading-relaxed shadow-inner border border-slate-800">
                {logs || "Menunggu perintah..."}
              </div>
            </div>
          )}

        </div>
    </div>
  );
};

export default ManagementModule;