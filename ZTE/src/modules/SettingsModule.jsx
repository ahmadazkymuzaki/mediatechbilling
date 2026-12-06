import React, { useState, useEffect } from 'react';
import { Save, Server, Lock, MessageSquare, User, RefreshCw, Globe, AlertTriangle, Send, Users, Circle, Bell, Network } from 'lucide-react';

const SettingsModule = ({ apiConfig }) => {
  const [form, setForm] = useState({ 
      ip: '', port: '', username: '', password: '', 
      tg_token: '', tg_admin_id: '', tg_group_id: '', tg_teknisi_ids: '',
      tg_notify_offline: true, tg_notify_interval: '30',
      mt_ip: '', mt_port: '80', mt_user: '', mt_pass: '',
      billing_api_url: '', billing_api_token: '', billing_olt_id: '',
      provisioning_api_key: '',
      auto_sync_enabled: false, auto_sync_interval: '360'
  });
  
  const [backendUrlInput, setBackendUrlInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [testLoading, setTestLoading] = useState(false);
  const [msg, setMsg] = useState(null);
  const [showApiKey, setShowApiKey] = useState(false);

  useEffect(() => {
      // Baca dari localStorage jika ada
      const savedUrl = localStorage.getItem('zte_api_url');
      if (savedUrl === '/') setBackendUrlInput(''); // Tampilkan kosong di UI
      else if (savedUrl) setBackendUrlInput(savedUrl);
      else if (apiConfig?.url && apiConfig.url !== '/') setBackendUrlInput(apiConfig.url);
      
      fetchSettings();
  }, [apiConfig]);

  // Fungsi helper untuk mendapatkan Base URL yang benar
  const getBaseUrl = () => {
      let finalUrl = localStorage.getItem('zte_api_url');
      if (!finalUrl) finalUrl = apiConfig?.url || '';
      if (finalUrl === '/' || finalUrl.trim() === '') return ''; // Gunakan relative path (ikut host saat ini)
      return finalUrl.replace(/\/$/, ""); // Hapus trailing slash jika ada
  };

  const fetchSettings = async () => {
      const targetApiUrl = getBaseUrl();
      try {
          // fetch ke endpoint relatif yang dijamin jalan di Cloudflare
          const res = await fetch(`${targetApiUrl}/settings`);
          if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
          const data = await res.json();
          if (data) {
              setForm({
                  ip: data.olt_ip || '', port: data.olt_port || '23', username: data.olt_user || '', password: data.olt_pass || '',
                  tg_token: data.tg_token || '', tg_admin_id: data.tg_admin_id || '', 
                  tg_group_id: data.tg_group_id || '', tg_teknisi_ids: data.tg_teknisi_ids || '',
                  tg_notify_offline: data.tg_notify_offline !== 'false',
                  tg_notify_interval: data.tg_notify_interval || '30',
                  mt_ip: data.mt_ip || '', mt_port: data.mt_port || '80', mt_user: data.mt_user || '', mt_pass: data.mt_pass || '',
                  billing_api_url: data.billing_api_url || '', billing_api_token: data.billing_api_token || '', billing_olt_id: data.billing_olt_id || '',
                  provisioning_api_key: data.provisioning_api_key || '',
                  auto_sync_enabled: data.auto_sync_enabled === 'true',
                  auto_sync_interval: data.auto_sync_interval || '360'
              });
          }
      } catch (e) { 
          console.error("Gagal load settings:", e);
          setMsg({ type: 'error', text: 'Gagal terhubung ke Backend API. Pastikan URL sudah benar atau kosongkan jika satu server.' });
      }
  };

  const handleSave = async () => {
      setLoading(true); setMsg(null);
      
      // Jika kolom URL kosong, kita simpan string '/' di localStorage
      let finalUrl = backendUrlInput.trim();
      if (finalUrl === '') finalUrl = '/';
      
      localStorage.setItem('zte_api_url', finalUrl);
      
      const targetApiUrl = finalUrl === '/' ? '' : finalUrl.replace(/\/$/, ""); 
      
      try {
          const res = await fetch(`${targetApiUrl}/settings`, { 
              method: 'POST', 
              headers: { 'Content-Type': 'application/json' }, 
              body: JSON.stringify(form) 
          });
          const json = await res.json();
          if (json.success) {
              setMsg({ type: 'success', text: '✅ Berhasil! Pengaturan telah disimpan di database dan file .env.' });
          } else { setMsg({ type: 'error', text: '❌ Gagal: ' + json.error }); }
      } catch (e) { setMsg({ type: 'error', text: '❌ Gagal menghubungi Server Backend!' }); } finally { setLoading(false); }
  };

  const generateApiKey = () => {
      const charset = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
      let retVal = "mediatech_";
      for (let i = 0; i < 24; ++i) {
          retVal += charset.charAt(Math.floor(Math.random() * charset.length));
      }
      setForm({...form, provisioning_api_key: retVal});
  };

  const handleTestBot = async () => {
      setTestLoading(true);
      const targetApiUrl = getBaseUrl();
      try {
          const res = await fetch(`${targetApiUrl}/settings/test-bot`, { method: 'POST' });
          const json = await res.json();
          if (json.success) {
              alert("✅ SUKSES! Cek Telegram Anda (atau Grup), bot seharusnya mengirim pesan tes.");
          } else {
              alert("❌ GAGAL: " + json.error);
          }
      } catch (e) { alert("Error Network: " + e.message); }
      finally { setTestLoading(false); }
  };

  return (
      <div className="max-w-4xl mx-auto animate-fadeIn grid gap-6 pb-10">
          
          <div className="bg-white p-8 rounded-2xl shadow-sm border border-slate-200 border-l-4 border-l-orange-500">
              <h2 className="text-xl font-bold text-slate-800 mb-4 flex items-center"><Globe className="w-6 h-6 mr-3 text-orange-500"/> Konfigurasi Server API</h2>
              <div>
                  <label className="block text-xs font-bold text-slate-500 uppercase mb-2">Backend API URL</label>
                  <input 
                      value={backendUrlInput} 
                      onChange={e => setBackendUrlInput(e.target.value)} 
                      className="w-full p-3 border border-orange-200 rounded-xl focus:ring-2 focus:ring-orange-500 outline-none font-mono text-sm" 
                      placeholder="Kosongkan jika menggunakan server yang sama (Cloudflare/Local)" 
                  />
                  <div className="mt-2 flex flex-col gap-1 text-xs font-medium text-slate-500">
                      <span className="text-orange-600 font-bold flex items-center"><AlertTriangle className="w-3 h-3 mr-1"/> Kosongkan kolom ini agar Web otomatis mengikuti domain Cloudflare!</span>
                  </div>
              </div>
          </div>

          <div className="bg-white p-8 rounded-2xl shadow-sm border border-slate-200">
              <h2 className="text-xl font-bold text-slate-800 mb-6 flex items-center"><Server className="w-6 h-6 mr-3 text-blue-600"/> Koneksi OLT (Telnet)</h2>
              <div className="space-y-6">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                      <div><label className="block text-xs font-bold text-slate-500 uppercase mb-2">IP Address OLT</label><div className="relative"><Server className="absolute left-3 top-3 w-5 h-5 text-slate-400"/><input value={form.ip} onChange={e => setForm({...form, ip: e.target.value})} className="w-full pl-10 p-3 border rounded-xl focus:ring-2 focus:ring-blue-500 outline-none" placeholder="192.168.1.1"/></div></div>
                      <div><label className="block text-xs font-bold text-slate-500 uppercase mb-2">Port Telnet</label><input value={form.port} onChange={e => setForm({...form, port: e.target.value})} className="w-full p-3 border rounded-xl focus:ring-2 focus:ring-blue-500 outline-none" placeholder="23"/></div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                      <div><label className="block text-xs font-bold text-slate-500 uppercase mb-2">Username</label><div className="relative"><Lock className="absolute left-3 top-3 w-5 h-5 text-slate-400"/><input value={form.username} onChange={e => setForm({...form, username: e.target.value})} className="w-full pl-10 p-3 border rounded-xl focus:ring-2 focus:ring-blue-500 outline-none" placeholder="zte"/></div></div>
                      <div><label className="block text-xs font-bold text-slate-500 uppercase mb-2">Password</label><div className="relative"><Lock className="absolute left-3 top-3 w-5 h-5 text-slate-400"/><input type="password" value={form.password} onChange={e => setForm({...form, password: e.target.value})} className="w-full pl-10 p-3 border rounded-xl focus:ring-2 focus:ring-blue-500 outline-none" placeholder="••••••"/></div></div>
                  </div>
              </div>
          </div>

          <div className="bg-white p-8 rounded-2xl shadow-sm border border-slate-200">
              <h2 className="text-xl font-bold text-slate-800 mb-6 flex items-center"><Network className="w-6 h-6 mr-3 text-indigo-500"/> Integrasi Mikrotik (API)</h2>
              <p className="text-xs text-slate-500 mb-6">Mikrotik harus menggunakan versi 7.1 ke atas (RouterOS v7) dan layanan <span className="font-bold">REST API (www/http) aktif</span>.</p>
              <div className="space-y-6">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                      <div><label className="block text-xs font-bold text-slate-500 uppercase mb-2">IP Address Mikrotik</label><div className="relative"><Server className="absolute left-3 top-3 w-5 h-5 text-slate-400"/><input value={form.mt_ip} onChange={e => setForm({...form, mt_ip: e.target.value})} className="w-full pl-10 p-3 border rounded-xl focus:ring-2 focus:ring-indigo-500 outline-none" placeholder="192.168.88.1"/></div></div>
                      <div><label className="block text-xs font-bold text-slate-500 uppercase mb-2">Port API (www)</label><input value={form.mt_port} onChange={e => setForm({...form, mt_port: e.target.value})} className="w-full p-3 border rounded-xl focus:ring-2 focus:ring-indigo-500 outline-none" placeholder="80"/></div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                      <div><label className="block text-xs font-bold text-slate-500 uppercase mb-2">Username API</label><div className="relative"><Lock className="absolute left-3 top-3 w-5 h-5 text-slate-400"/><input value={form.mt_user} onChange={e => setForm({...form, mt_user: e.target.value})} className="w-full pl-10 p-3 border rounded-xl focus:ring-2 focus:ring-indigo-500 outline-none" placeholder="admin"/></div></div>
                      <div><label className="block text-xs font-bold text-slate-500 uppercase mb-2">Password API</label><div className="relative"><Lock className="absolute left-3 top-3 w-5 h-5 text-slate-400"/><input type="password" value={form.mt_pass} onChange={e => setForm({...form, mt_pass: e.target.value})} className="w-full pl-10 p-3 border rounded-xl focus:ring-2 focus:ring-indigo-500 outline-none" placeholder="••••••"/></div></div>
                  </div>
              </div>
          </div>

          <div className="bg-white p-8 rounded-2xl shadow-sm border border-slate-200 border-l-4 border-l-blue-600">
              <div className="flex items-center justify-between mb-6">
                <h2 className="text-xl font-bold text-slate-800 flex items-center"><Globe className="w-6 h-6 mr-3 text-blue-600"/> Integrasi Billing System (Pusat)</h2>
                <div className="px-3 py-1 bg-blue-50 text-blue-600 rounded-lg text-[10px] font-bold uppercase tracking-wider border border-blue-100 italic">Data Sinkronisasi</div>
              </div>
              <p className="text-xs text-slate-500 mb-6">Hubungkan ke server Billing MediaTech untuk sinkronisasi pelanggan dan data ONU secara otomatis.</p>
              
              <div className="space-y-6">
                  <div>
                      <label className="block text-xs font-bold text-slate-500 uppercase mb-2">Billing API URL (Internal/External)</label>
                      <input value={form.billing_api_url} onChange={e => setForm({...form, billing_api_url: e.target.value})} className="w-full p-3 border rounded-xl focus:ring-2 focus:ring-blue-500 outline-none font-mono text-sm bg-slate-50 border-slate-200" placeholder="https://billing.mediatechdigital.net"/>
                      <p className="text-[10px] text-slate-400 mt-1 italic">Domain utama aplikasi Billing tanpa tanda miring di akhir.</p>
                  </div>
                  <div>
                      <label className="block text-xs font-bold text-slate-500 uppercase mb-2">Billing API Bearer Token</label>
                      <div className="relative">
                        <Lock className="absolute left-3 top-3 w-4 h-4 text-slate-400"/>
                        <input type="password" value={form.billing_api_token} onChange={e => setForm({...form, billing_api_token: e.target.value})} className="w-full pl-10 p-3 border rounded-xl focus:ring-2 focus:ring-blue-500 outline-none font-mono text-sm bg-slate-50 border-slate-200" placeholder="mediatech_..."/>
                      </div>
                      <p className="text-[10px] text-slate-400 mt-1 italic">Dapatkan Token ini di menu (Data Master {"->"} API Token) pada App Billing.</p>
                  </div>
                  <div>
                      <label className="block text-xs font-bold text-slate-500 uppercase mb-2">Billing OLT ID (ID OLT ini di sistem Billing)</label>
                      <input value={form.billing_olt_id} onChange={e => setForm({...form, billing_olt_id: e.target.value})} className="w-full p-3 border rounded-xl focus:ring-2 focus:ring-blue-500 outline-none font-mono text-sm bg-slate-50 border-slate-200" placeholder="1"/>
                      <p className="text-[10px] text-slate-400 mt-1 italic">ID numerik yang muncul di tabel Manajemen OLT Pusat.</p>
                  </div>
                  <div className="pt-4 border-t border-slate-100">
                      <label className="block text-xs font-bold text-blue-600 uppercase mb-2 flex items-center"><Server className="w-3 h-3 mr-2"/> Provisioning API Key (Incoming Security)</label>
                      <div className="relative group">
                        <Lock className="absolute left-3 top-3 w-4 h-4 text-blue-400"/>
                        <input 
                          type={showApiKey ? "text" : "password"} 
                          value={form.provisioning_api_key} 
                          onChange={e => setForm({...form, provisioning_api_key: e.target.value})} 
                          className="w-full pl-10 pr-24 p-3 border border-blue-200 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none font-mono text-sm bg-blue-50/30" 
                          placeholder="mediatech_..."
                        />
                        <div className="absolute right-2 top-2 flex gap-1">
                          <button 
                            type="button"
                            onClick={() => setShowApiKey(!showApiKey)}
                            className="p-1.5 text-blue-600 hover:bg-blue-100 rounded-lg transition-colors"
                            title={showApiKey ? "Sembunyikan" : "Lihat"}
                          >
                            {showApiKey ? <Circle className="w-4 h-4"/> : <RefreshCw className="w-4 h-4"/>}
                          </button>
                          <button 
                            type="button"
                            onClick={generateApiKey}
                            className="bg-blue-600 text-white px-3 py-1.5 rounded-lg text-[10px] font-bold hover:bg-blue-700 shadow-sm transition-all"
                          >
                            GENERATE
                          </button>
                        </div>
                      </div>
                      <p className="text-[10px] text-slate-500 mt-2 italic">Masukkan <b>Zte Provisioning Key</b> yang Anda generate di sistem Billing agar perintah provisioning diterima oleh server ini.</p>
                  </div>
              </div>

              {/* BANTUAN INTEGRASI BOX */}
              <div className="mt-8 p-6 bg-slate-50 rounded-2xl border border-slate-200 border-dashed">
                  <h3 className="text-sm font-bold text-slate-800 mb-4 flex items-center">
                    <AlertTriangle className="w-4 h-4 mr-2 text-blue-600"/> 📖 Panduan Mendapatkan Data Integrasi
                  </h3>
                  <div className="space-y-4 text-xs text-slate-600 leading-relaxed">
                      <div className="flex gap-3">
                        <div className="w-5 h-5 rounded-full bg-blue-600 text-white flex-shrink-0 flex items-center justify-center font-bold">1</div>
                        <p><b>Billing API URL:</b> Masukkan domain dasar sistem Billing Anda. Pastikan diawali dengan <code>http://</code> atau <code>https://</code>.</p>
                      </div>
                      <div className="flex gap-3">
                        <div className="w-5 h-5 rounded-full bg-blue-600 text-white flex-shrink-0 flex items-center justify-center font-bold">2</div>
                        <p><b>Bearer Token:</b> Login ke Billing Pusat, pergi ke menu <b>Pengaturan {"->"} Security {"->"} API Keys</b>. Jika belum ada, buat baru dan salin kodenya ke sini.</p>
                      </div>
                      <div className="flex gap-3">
                        <div className="w-5 h-5 rounded-full bg-blue-600 text-white flex-shrink-0 flex items-center justify-center font-bold">3</div>
                        <p><b>OLT ID:</b> Di menu <b>Network {`>`} Manajemen OLT</b> di Billing Pusat, lihat angka kolom pertama atau cek di URL saat klik Edit OLT (contoh: <code>.../edit/5</code> maka ID-nya adalah 5).</p>
                      </div>
                  </div>
                  <div className="mt-5 pt-4 border-t border-slate-200">
                      <p className="text-[10px] text-slate-500 flex items-center">
                        <Lock className="w-3 h-3 mr-1"/> Data ini dijaga kerahasiaannya dan hanya disimpan di database lokal OLT Manager.
                      </p>
                  </div>
              </div>
          </div>

          <div className="bg-white p-8 rounded-2xl shadow-sm border border-slate-200">
              <div className="flex items-center justify-between mb-6">
                  <h2 className="text-xl font-bold text-slate-800 flex items-center"><MessageSquare className="w-6 h-6 mr-3 text-cyan-500"/> Notifikasi Telegram</h2>
                  <button onClick={handleTestBot} disabled={testLoading} className="px-4 py-2 bg-cyan-100 text-cyan-700 font-bold rounded-lg hover:bg-cyan-200 transition-colors flex items-center text-sm shadow-sm">
                      {testLoading ? <RefreshCw className="w-4 h-4 animate-spin"/> : <><Send className="w-3 h-3 mr-2"/> Tes Bot</>}
                  </button>
              </div>
              <div className="space-y-6">
                  <div>
                      <label className="block text-xs font-bold text-slate-500 uppercase mb-2">Bot Token</label>
                      <div className="relative"><MessageSquare className="absolute left-3 top-3 w-5 h-5 text-slate-400"/><input value={form.tg_token} onChange={e => setForm({...form, tg_token: e.target.value})} className="w-full pl-10 p-3 border rounded-xl focus:ring-2 focus:ring-cyan-500 outline-none font-mono text-sm" placeholder="123456:ABC-DEF..."/></div>
                  </div>
                  
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                      <div>
                          <label className="block text-xs font-bold text-slate-500 uppercase mb-2">Super Admin ID (Owner)</label>
                          <div className="relative"><User className="absolute left-3 top-3 w-5 h-5 text-slate-400"/><input value={form.tg_admin_id} onChange={e => setForm({...form, tg_admin_id: e.target.value})} className="w-full pl-10 p-3 border rounded-xl focus:ring-2 focus:ring-cyan-500 outline-none font-mono text-sm" placeholder="11223344"/></div>
                      </div>
                      <div>
                          <label className="block text-xs font-bold text-slate-500 uppercase mb-2">ID Grup OLT (Opsional)</label>
                          <div className="relative"><Circle className="absolute left-3 top-3 w-5 h-5 text-slate-400"/><input value={form.tg_group_id} onChange={e => setForm({...form, tg_group_id: e.target.value})} className="w-full pl-10 p-3 border rounded-xl focus:ring-2 focus:ring-cyan-500 outline-none font-mono text-sm" placeholder="-100987654321"/></div>
                      </div>
                  </div>

                  <div>
                      <label className="block text-xs font-bold text-slate-500 uppercase mb-2">ID Teknisi (Bisa lebih dari 1, pisahkan dengan koma)</label>
                      <div className="relative"><Users className="absolute left-3 top-3 w-5 h-5 text-slate-400"/>
                      <textarea rows="2" value={form.tg_teknisi_ids} onChange={e => setForm({...form, tg_teknisi_ids: e.target.value})} className="w-full pl-10 p-3 border rounded-xl focus:ring-2 focus:ring-cyan-500 outline-none font-mono text-sm" placeholder="123456, 987654, 112233"/>
                      </div>
                      <p className="text-xs text-slate-500 mt-1">Teknisi yang ID-nya ada di atas otomatis dapat mengakses perintah Bot tanpa perlu ditambahkan via /adduser.</p>
                  </div>

                  <div className="border-t border-slate-100 pt-6 mt-6">
                      <h3 className="text-sm font-bold text-slate-800 mb-4 flex items-center"><Bell className="w-4 h-4 mr-2 text-cyan-500"/> Pengaturan Auto-Scan Offline</h3>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 bg-slate-50 p-4 rounded-xl border border-slate-100">
                          <div>
                              <label className="block text-xs font-bold text-slate-500 uppercase mb-3">Status Notifikasi</label>
                              <label className="flex items-center cursor-pointer group">
                                  <input 
                                      type="checkbox" 
                                      checked={!!form.tg_notify_offline} 
                                      onChange={e => setForm(prev => ({...prev, tg_notify_offline: e.target.checked}))} 
                                      className="sr-only peer" 
                                  />
                                  <div className="relative w-11 h-6 bg-slate-300 peer-focus:outline-none peer-focus:ring-4 peer-focus:ring-cyan-300 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-cyan-500"></div>
                                  <span className="ml-3 text-sm font-bold text-slate-700">{form.tg_notify_offline ? 'Aktif' : 'Non-aktif'}</span>
                              </label>
                          </div>
                          <div>
                              <label className="block text-xs font-bold text-slate-500 uppercase mb-2">Interval Scan Pengecekan</label>
                              <select 
                                  value={form.tg_notify_interval} 
                                  onChange={e => setForm({...form, tg_notify_interval: e.target.value})} 
                                  disabled={!form.tg_notify_offline}
                                  className="w-full p-2.5 border border-slate-200 rounded-xl focus:ring-2 focus:ring-cyan-500 outline-none text-sm font-bold text-slate-700 disabled:bg-slate-200 disabled:text-slate-400 cursor-pointer"
                              >
                                  <option value="30">Setiap 30 Detik</option>
                                  <option value="60">Setiap 1 Menit</option>
                                  <option value="120">Setiap 2 Menit</option>
                                  <option value="300">Setiap 5 Menit</option>
                                  <option value="600">Setiap 10 Menit</option>
                                  <option value="1800">Setiap 30 Menit</option>
                                  <option value="3600">Setiap 1 Jam</option>
                              </select>
                          </div>
                      </div>
                  </div>

                  <div className="border-t border-slate-100 pt-6 mt-6">
                      <h3 className="text-sm font-bold text-slate-800 mb-4 flex items-center"><RefreshCw className="w-4 h-4 mr-2 text-indigo-500"/> Background Auto-Sync ONU</h3>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 bg-slate-50 p-4 rounded-xl border border-slate-100">
                          <div>
                              <label className="block text-xs font-bold text-slate-500 uppercase mb-3">Otomatis Update Detail</label>
                              <label className="flex items-center cursor-pointer group">
                                  <input 
                                      type="checkbox" 
                                      checked={!!form.auto_sync_enabled} 
                                      onChange={e => setForm(prev => ({...prev, auto_sync_enabled: e.target.checked}))} 
                                      className="sr-only peer" 
                                  />
                                  <div className="relative w-11 h-6 bg-slate-300 peer-focus:outline-none peer-focus:ring-4 peer-focus:ring-indigo-300 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-indigo-600"></div>
                                  <span className="ml-3 text-sm font-bold text-slate-700">{form.auto_sync_enabled ? 'Aktif' : 'Non-aktif'}</span>
                              </label>
                          </div>
                          <div>
                              <label className="block text-xs font-bold text-slate-500 uppercase mb-2">Interval Sinkronisasi</label>
                              <select 
                                  value={form.auto_sync_interval} 
                                  onChange={e => setForm({...form, auto_sync_interval: e.target.value})} 
                                  disabled={!form.auto_sync_enabled}
                                  className="w-full p-2.5 border border-slate-200 rounded-xl focus:ring-2 focus:ring-indigo-500 outline-none text-sm font-bold text-slate-700 disabled:bg-slate-200 disabled:text-slate-400 cursor-pointer"
                              >
                                  <option value="60">Setiap 1 Jam</option>
                                  <option value="180">Setiap 3 Jam</option>
                                  <option value="360">Setiap 6 Jam</option>
                                  <option value="720">Setiap 12 Jam</option>
                                  <option value="1440">Setiap 24 Jam (Sekali Sehari)</option>
                              </select>
                          </div>
                      </div>
                  </div>
              </div>
          </div>

          {msg && <div className={`p-4 rounded-xl text-sm font-bold shadow-lg ${msg.type === 'success' ? 'bg-green-100 text-green-700 border border-green-200' : 'bg-red-100 text-red-700 border border-red-200'}`}>{msg.text}</div>}
          
          <div className="flex justify-end pb-10">
              <button onClick={handleSave} disabled={loading} className="w-full bg-slate-800 hover:bg-slate-700 text-white px-8 py-4 rounded-xl font-bold shadow-2xl transition-all flex items-center justify-center">
                  {loading ? <RefreshCw className="w-5 h-5 animate-spin mr-2"/> : <Save className="w-5 h-5 mr-2"/>} Simpan & Terapkan Pengaturan
              </button>
          </div>
      </div>
  );
};

export default SettingsModule;