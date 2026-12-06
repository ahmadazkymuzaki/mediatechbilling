import React, { useState, useEffect } from 'react';
import { Settings, RefreshCw, Zap, Sliders, Edit3, DownloadCloud, PlusSquare, Network, Box, FileText, Globe, MapPin, Trash2, Eye, Info, History, Search, Activity } from 'lucide-react';

const ProvisioningModule = ({ config: initialConfig, setConfig: setParentConfig, onSaveHistory, oltCreds, apiConfig, bulkData = [], activeTab, provisioningHistory = [] }) => {
  const [currentTab, setCurrentTab] = useState(activeTab || 'direct');
  const [historySearch, setHistorySearch] = useState('');

  useEffect(() => {
    if (activeTab) setCurrentTab(activeTab);
  }, [activeTab]);

  const [script, setScript] = useState('');
  const [isProvisioning, setIsProvisioning] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [logs, setLogs] = useState([]);
  
  // Pastikan config selalu berupa object, mencegah error undefined
  const [config, setLocalConfig] = useState(initialConfig || {});
   
  const [isBulkMode, setIsBulkMode] = useState(false);
  const [bulkInput, setBulkInput] = useState(''); 
  const [bulkProgress, setBulkProgress] = useState({ current: 0, total: 0 });
  const [bulkSourceMap, setBulkSourceMap] = useState({});

  const [toolMode, setToolMode] = useState('vlan'); 
  const [vlanForm, setVlanForm] = useState({ id: '', name: '' });
  const [profileForm, setProfileForm] = useState({ type: 'tcont', name: '', val1: '102400', val2: '102400' });
  const [serviceForm, setServiceForm] = useState({ gemport: '1', tcont: '1', servicePort: '1', vlan: '', traffic: 'default' });

  const [tcontProfiles, setTcontProfiles] = useState(["default", "UP-50M", "UP-100M", "UP-1G"]);
  const [trafficProfiles, setTrafficProfiles] = useState(["default", "DOWN-50M", "DOWN-100M", "DOWN-1G"]);
  const [modemTypes, setModemTypes] = useState(["XPON", "CGW", "ALL-GPON", "ZTE-F609", "ZTE-F660"]);
  const [mikrotikProfiles, setMikrotikProfiles] = useState([]);
  
  // ONU TYPE STATE
  const [newOnuTypeName, setNewOnuTypeName] = useState('');
  const [onuTypeLoading, setOnuTypeLoading] = useState(false);
  const [selectedOnuTypeDetail, setSelectedOnuTypeDetail] = useState(null);
  
  // BILLING SEARCH STATE
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerResults, setCustomerResults] = useState([]);
  const [isSearching, setIsSearching] = useState(false);
  const [selectedCustomer, setSelectedCustomer] = useState(null);

  // Helper cerdas agar aman saat URL dikosongkan (Cloudflare Tunnel safe)
  const getBackendUrl = () => {
      let url = apiConfig?.url || '';
      if (url === '/') return '';
      return url.replace(/\/$/, "");
  };

  useEffect(() => {
      if (bulkData && bulkData.length > 0) {
          setIsBulkMode(true);
          const sourceMap = {};
          const textLines = bulkData.map(item => {
              sourceMap[item.sn] = { rack: item.rack, shelf: item.shelf, slot: item.slot, port: item.port };
              const shortSn = item.sn.length > 4 ? item.sn.slice(-4) : "NEW";
              return `${item.sn} User_${shortSn} ${config.vlanService || ''}`;
          });
          setBulkSourceMap(sourceMap);
          setBulkInput(textLines.join('\n'));
          const first = bulkData[0];
          setLocalConfig(prev => ({ ...(prev || {}), rack: first.rack, shelf: first.shelf, slot: first.slot, port: first.port }));
      }
  }, [bulkData]);

  useEffect(() => {
      const loadProfiles = async () => {
          const backendUrl = getBackendUrl();
          try {
              const res = await fetch(`${backendUrl}/profiles`);
              const data = await res.json();
              if (data.tcont?.length) setTcontProfiles(data.tcont);
              if (data.traffic?.length) setTrafficProfiles(data.traffic);
              if (data.modem?.length) setModemTypes(data.modem);
              
              const mtRes = await fetch(`${backendUrl}/mikrotik/profiles`);
              const mtData = await mtRes.json();
              if (mtData.success && mtData.profiles) {
                  setMikrotikProfiles(mtData.profiles);
                  if (mtData.profiles.length > 0 && !config.pppoeProfile) {
                      setLocalConfig(prev => ({ ...(prev || {}), pppoeProfile: mtData.profiles[0] }));
                  }
              }
          } catch (e) { }
      };
      loadProfiles();
  }, [apiConfig]); 

  useEffect(() => { setParentConfig(config); }, [config, setParentConfig]);
  useEffect(() => { setLocalConfig(initialConfig || {}); }, [initialConfig]);

  const handleAutoServicePort = async () => {
      const backendUrl = getBackendUrl();
      try {
          const res = await fetch(`${backendUrl}/service-port/next`);
          const data = await res.json();
          if (data.success && data.nextId) {
             setLocalConfig(prev => ({...(prev || {}), servicePortId: data.nextId}));
          }
      } catch(e) { alert("Gagal fetch ID: " + e.message); }
  };

  const handleNextOnuIndex = async () => {
      const { rack, shelf, slot, port } = config || {};
      if (!rack || !shelf || !slot || !port) return alert("Harap tentukan lokasi Rack/Shelf/Slot/Port terlebih dahulu!");
      
      const backendUrl = getBackendUrl();
      try {
          const res = await fetch(`${backendUrl}/onu/next-index?rack=${rack}&shelf=${shelf}&slot=${slot}&port=${port}`);
          const data = await res.json();
          if (data.success && data.nextIndex) {
              setLocalConfig(prev => ({...(prev || {}), onuIndex: data.nextIndex}));
          } else if (data.error) {
              alert("Gagal: " + data.error);
          }
      } catch(e) { alert("Error fetch ONU ID: " + e.message); }
  };

  const getUserLocation = () => {
      if (navigator.geolocation) {
          navigator.geolocation.getCurrentPosition(
              (pos) => setLocalConfig({...config, lat: pos.coords.latitude, lng: pos.coords.longitude}),
              () => alert("Gagal mendapatkan lokasi! Pastikan GPS/Location aktif di browser Anda.")
          );
      } else { alert("Geolocation tidak didukung oleh browser ini."); }
  };

  useEffect(() => {
    setLocalConfig(prev => ({ ...(prev || {}), tcontProfile: prev?.tcontProfile || 'default', trafficProfile: prev?.trafficProfile || 'default' }));
  }, []);

  const handleCustomerSearch = async (val) => {
      setCustomerSearch(val);
      if (val.length < 3) { setCustomerResults([]); return; }
      
      setIsSearching(true);
      const backendUrl = getBackendUrl();
      try {
          const res = await fetch(`${backendUrl}/billing/customers/search?q=${encodeURIComponent(val)}`);
          const data = await res.json();
          if (data.success) {
              setCustomerResults(data.data || []);
          }
      } catch (e) { console.error("Search error:", e); }
      finally { setIsSearching(false); }
  };

  const selectCustomer = (c) => {
      setSelectedCustomer(c);
      setCustomerResults([]);
      setCustomerSearch('');
      setLocalConfig(prev => ({
          ...prev,
          name: c.name,
          pppoeUser: c.pppoe_username || c.username || '',
          wa: c.phone || '',
          customer_id: c.id,
          sn: c.onu_sn || prev.sn || '' 
      }));
  };

  const buildSingleScript = (params, locationOverride = null) => {
    const p = params || {};
    const rack = locationOverride?.rack || p.rack || '';
    const shelf = locationOverride?.shelf || p.shelf || '';
    const slot = locationOverride?.slot || p.slot || '';
    const port = locationOverride?.port || p.port || '';
      
    const onuIndex = p.onuIndex || '1';
    const sn = p.sn || '';
    const name = (p.name || '').trim();
    const desc = (p.desc || p.name || '').trim();
    const vlanService = p.vlanService || '100';
    const vlanMode = p.vlanMode || 'both'; // 'both' or 'olt_only'
    const onuType = p.onuType || 'ZTE-F609'; // Default to ZTE-F609
    
    // Fixed indices for standard registration as per working script
    const tcontIndex = '1';
    const gemportIndex = '1';
    const safeTcont = p.tcontProfile || 'default';
    const pppoeUser = p.pppoeUser || '';
    const pppoePass = p.pppoePass || '';

    const interfaceID = `gpon-olt_${rack}/${shelf}/${slot}`;
    const onuInterfaceID = `gpon-onu_${rack}/${shelf}/${slot}:${onuIndex}`;

    let g = `! --- CONFIG: ${name} (${sn}) LOC: ${rack}/${shelf}/${slot}/${port} ---\n`;
    
    g += `interface ${interfaceID}\n`;
    g += `onu ${onuIndex} type ${onuType} sn ${sn}\n`;
    g += `exit\n`;
    g += `!DELAY 2000\n`; 
      
    const servicePortId = p.servicePortId || '1';
    
    g += `interface ${onuInterfaceID}\n`;
    if (name) g += `name ${name}\n`;
    if (desc) g += `description ${desc}\n`;
    g += `tcont ${tcontIndex} name TCONT-${tcontIndex} profile ${safeTcont}\n`;
    g += `gemport ${gemportIndex} name GEM-${gemportIndex} tcont ${tcontIndex}\n`;
    g += `gemport ${gemportIndex} traffic-limit upstream default downstream default\n`; 
    g += `service-port ${servicePortId} vport 1 user-vlan ${vlanService} vlan ${vlanService}\n`;
    g += `exit\n`;
    g += `!DELAY 500\n`; 

    g += `pon-onu-mng ${onuInterfaceID}\n`;
    g += `service 1 gemport ${gemportIndex} vlan ${vlanService}\n`;
    
    if (vlanMode === 'olt_only') {
        g += `vlan port veip_1 mode untag vlan ${vlanService}\n`;
        g += `vlan port veip_1 pvid ${vlanService}\n`;
    } else {
        g += `vlan port veip_1 mode trunk\n`;
    }
    
    if (pppoeUser && pppoePass) {
        if (vlanMode === 'olt_only') {
            g += `wan-ip 1 mode pppoe username ${pppoeUser} password ${pppoePass} host 1\n`;
        } else {
            g += `wan-ip 1 mode pppoe username ${pppoeUser} password ${pppoePass} vlan-profile ${vlanService} host 1\n`;
        }
    }
    
    g += `exit\n\n`;
      
    return g;
  };

  useEffect(() => {
    if (!isBulkMode) {
        let g = `configure terminal\n` + buildSingleScript(config) + `write\n`;
        setScript(g);
    } else {
        const lines = bulkInput.trim().split('\n').filter(l => l.trim());
        if (lines.length === 0) { setScript("! Masukkan data bulk..."); return; }
        let fullScript = `configure terminal\n`;
        let currentOnuId = parseInt(config.onuIndex) || 1;
        let currentServicePort = parseInt(config.servicePortId) || 1000;
        lines.forEach((line) => {
            const parts = line.split(/[\s,]+/); 
            if (parts.length >= 2) {
                const sn = parts[0];
                let vlan = config.vlanService;
                let nameParts = parts.slice(1);
                if (nameParts.length > 1 && /^\d+$/.test(nameParts[nameParts.length - 1])) vlan = nameParts.pop();
                const name = nameParts.join(" ");
                const locationOverride = bulkSourceMap[sn] || null;
                fullScript += buildSingleScript({ ...config, onuIndex: currentOnuId, servicePortId: currentServicePort, sn, name, vlanService: vlan }, locationOverride);
                currentOnuId++; currentServicePort++;
            }
        });
        fullScript += `write\n`;
        setScript(fullScript);
    }
  }, [config, isBulkMode, bulkInput, bulkSourceMap]);

  const runBulkProvision = async () => {
      const lines = bulkInput.trim().split('\n').filter(l => l.trim());
      if (lines.length === 0) return alert("Data kosong!");
      setIsProvisioning(true); setLogs(["🚀 MEMULAI BULK PROVISIONING..."]); setBulkProgress({ current: 0, total: lines.length });
      const backendUrl = getBackendUrl();
      let currentOnuId = parseInt(config.onuIndex) || 1; let currentServicePort = parseInt(config.servicePortId) || 1; let successCount = 0;
      for (let i = 0; i < lines.length; i++) {
          const line = lines[i]; const parts = line.split(/[\s,]+/); if (parts.length < 2) continue;
          const sn = parts[0]; let vlan = config.vlanService; let nameParts = parts.slice(1); if (nameParts.length > 1 && /^\d+$/.test(nameParts[nameParts.length - 1])) vlan = nameParts.pop(); const name = nameParts.join(" ");
          const loc = bulkSourceMap[sn] || { rack: config.rack, shelf: config.shelf, slot: config.slot, port: config.port };
          setLogs(p => [...p, `⏳ [${i+1}/${lines.length}] Register ${name} (${sn})...`]);
          const singleScript = `configure terminal\n` + buildSingleScript({ ...config, onuIndex: currentOnuId, servicePortId: currentServicePort, sn, name, vlanService: vlan }, loc) + `write\n`;
          try {
              const res = await fetch(`${backendUrl}/provision`, { 
                  method:'POST', 
                  headers:{
                      'Content-Type':'application/json',
                      'x-api-key': apiConfig.apiKey
                  }, 
                  body: JSON.stringify({ ...oltCreds, script: singleScript, meta: { sn, name, servicePort: currentServicePort, interface: `${loc.rack}/${loc.shelf}/${loc.slot}/${loc.port}:${currentOnuId}` } }) 
              });
              const d = await res.json();
              if (d.success) { setLogs(p => [...p, `✅ Sukses: ${name}`]); successCount++; } else { setLogs(p => [...p, `❌ Gagal ${name}: ${d.logs?.[0] || d.error || 'Terjadi kesalahan'}`]); }
          } catch(e) { setLogs(p => [...p, `❌ Error: ${e.message}`]); }
          setBulkProgress({ current: i + 1, total: lines.length }); currentOnuId++; currentServicePort++; await new Promise(r => setTimeout(r, 1000));
      }
      setLogs(p => [...p, `🎉 SELESAI! Sukses: ${successCount}`]); if (onSaveHistory) onSaveHistory(); setIsProvisioning(false);
  };

  const runSingleProvision = async () => {
     if(!config.sn || !config.name) return alert("Data wajib diisi!");
     setIsProvisioning(true); setLogs(["Connecting to OLT..."]);
     const backendUrl = getBackendUrl();
     
     const metaData = { 
         sn: config.sn, 
         name: config.name, 
         servicePort: config.servicePortId, 
         interface: `${config.rack}/${config.shelf}/${config.slot}/${config.port}:${config.onuIndex}`,
         rack: config.rack, shelf: config.shelf, slot: config.slot, port: config.port, onuIndex: config.onuIndex, vlan: config.vlanService,
         pppoeUser: config.pppoeUser,
         pppoePass: config.pppoePass,
         pppoeProfile: config.pppoeProfile,
         lat: config.lat,
         lng: config.lng,
         wa: config.wa 
     };

     try {
       const res = await fetch(`${backendUrl}/provision`, { 
           method:'POST', 
           headers:{
               'Content-Type':'application/json',
               'x-api-key': apiConfig.apiKey
           }, 
           body: JSON.stringify({ ...oltCreds, script, meta: metaData }) 
       });
       const d = await res.json();
       if(d.success) { setLogs(p => [...p, "--- LOG ---", ...(d.logs || []), "✅ SUKSES SEPENUHNYA!"]); if (onSaveHistory) onSaveHistory(); }
       else { setLogs(p => [...p, "❌ GAGAL: " + (d.logs?.[0] || d.error || 'Koneksi bermasalah')]); }
     } catch(e) { setLogs(p=>[...p, "❌ ERROR: "+e.message]); } finally { setIsProvisioning(false); }
  };

  const executeCustomScript = async (customScript) => { setIsProvisioning(true); setLogs(["Executing Tool..."]); const backendUrl = getBackendUrl(); try { const res = await fetch(`${backendUrl}/provision`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': apiConfig.apiKey }, body: JSON.stringify({ ...oltCreds, script: customScript }) }); const d = await res.json(); if (d.success) setLogs(p => [...p, "--- RESULT ---", ...(d.logs || []), "✅ SUKSES!"]); else setLogs(p => [...p, "❌ GAGAL: " + (d.logs?.[0] || d.error || 'Server error')]); } catch (e) { setLogs(p => [...p, "❌ ERROR: " + e.message]); } finally { setIsProvisioning(false); } };
  
  const handleToolExecute = () => {
    let g = `configure terminal\n`;
    if (toolMode === 'vlan') {
        g += `vlan ${vlanForm.id}\n`;
        if (vlanForm.name) g += `name ${vlanForm.name}\n`;
        g += `exit\n`;
    } else if (toolMode === 'profile') {
        g += `gpon\n`;
        if (profileForm.type === 'tcont') {
            g += `profile tcont ${profileForm.name} type 4 maximum ${profileForm.val1}\n`;
        } else {
            g += `profile traffic ${profileForm.name} sir ${profileForm.val1} pir ${profileForm.val2}\n`;
        }
        g += `exit\n`;
    } else if (toolMode === 'service') {
        const iface = `gpon-onu_${config.rack}/${config.shelf}/${config.slot}:${config.onuIndex}`;
        g += `interface ${iface}\n`;
        g += `gemport ${serviceForm.gemport} name GEM-${serviceForm.gemport} tcont ${serviceForm.tcont}\n`;
        g += `gemport ${serviceForm.gemport} traffic-limit upstream default downstream ${serviceForm.traffic}\n`;
        g += `service-port ${serviceForm.servicePort} vport 1 user-vlan ${serviceForm.vlan} vlan ${serviceForm.vlan}\n`;
        g += `exit\n`;
    }
    g += `write\n`;
    executeCustomScript(g);
  };

  const loadOnuTypes = async (silent = false) => {
    if (!oltCreds.ip) return;
    if (!silent) setOnuTypeLoading(true);
    const backendUrl = getBackendUrl();
    try {
        const res = await fetch(`${backendUrl}/olt/onu-type/list`, {
            method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(oltCreds)
        });
        const json = await res.json();
        if (json.success && json.types) {
            setModemTypes(json.types);
            return json.types;
        }
    } catch(e) { console.error("Gagal load ONU Types:", e); }
    finally { if (!silent) setOnuTypeLoading(false); }
    return [];
  };

  const createOnuType = async () => {
    if (!newOnuTypeName) return alert("Masukan Nama ONU Type!");
    setIsProvisioning(true);
    const backendUrl = getBackendUrl();
    try {
        const res = await fetch(`${backendUrl}/olt/onu-type/create`, {
            method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ ...oltCreds, typeName: newOnuTypeName })
        });
        const json = await res.json();
        if(json.success) {
            setNewOnuTypeName('');
            loadOnuTypes();
            alert("ONU Type berhasil dibuat!");
        } else { alert("Gagal: " + json.output); }
    } catch(e) { alert("Error: " + e.message); }
    finally { setIsProvisioning(false); }
  };

  const deleteOnuType = async (typeName) => {
    if (!confirm(`Hapus ONU Type "${typeName}"?`)) return;
    setIsProvisioning(true);
    const backendUrl = getBackendUrl();
    try {
        const res = await fetch(`${backendUrl}/olt/onu-type/delete`, {
            method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ ...oltCreds, typeName })
        });
        const json = await res.json();
        if(json.success) {
            loadOnuTypes();
            alert("ONU Type dihapus!");
        } else { alert("Gagal: " + json.output); }
    } catch(e) { alert("Error: " + e.message); }
    finally { setIsProvisioning(false); }
  };

  const fetchOnuTypeDetail = async (typeName) => {
    setIsProvisioning(true);
    const backendUrl = getBackendUrl();
    try {
        const res = await fetch(`${backendUrl}/olt/onu-type/detail`, {
            method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ ...oltCreds, typeName })
        });
        const json = await res.json();
        if(json.success) {
            setSelectedOnuTypeDetail({ name: typeName, raw: json.output });
        } else { alert("Gagal mengambil detail."); }
    } catch(e) { alert("Error: " + e.message); }
    finally { setIsProvisioning(false); }
  };

  useEffect(() => {
    if (currentTab === 'tools' && toolMode === 'onu-type') loadOnuTypes();
  }, [currentTab, toolMode]);

  const renderToolTutorial = () => {
      if (toolMode === 'vlan') {
          return (
              <div className="bg-blue-50 p-4 rounded-xl border border-blue-100 text-xs text-blue-800 leading-relaxed animate-fadeIn">
                  <h4 className="font-bold mb-1 flex items-center"><Network className="w-3 h-3 mr-1"/> Tutorial: Manage VLAN</h4>
                  <p>Gunakan fitur ini untuk membuat VLAN ID baru di dalam OLT sebelum digunakan oleh pelanggan. Jika VLAN belum ada di OLT, maka registrasi ONU akan gagal.</p>
                  <ul className="list-disc ml-4 mt-2 font-medium">
                      <li><b>VLAN ID:</b> Angka 1 - 4094.</li>
                      <li><b>VLAN Name:</b> Label bantuan (misal: INTERNET_VLAN).</li>
                  </ul>
              </div>
          );
      }
      if (toolMode === 'profile') {
          return (
              <div className="bg-purple-50 p-4 rounded-xl border border-purple-100 text-xs text-purple-800 leading-relaxed animate-fadeIn">
                  <h4 className="font-bold mb-1 flex items-center"><Box className="w-3 h-3 mr-1"/> Tutorial: Manage Profile</h4>
                  <p>Profil menentukan kecepatan (Bandwidth) pelanggan.</p>
                  <ul className="list-disc ml-4 mt-2 font-medium space-y-1">
                      <li><b>T-CONT:</b> Untuk mengatur limit <b>UPLOAD</b>.</li>
                      <li><b>Traffic Profile:</b> Untuk mengatur limit <b>DOWNLOAD</b>.</li>
                      <li><b>Nilai Bandwidth:</b> Masukkan dalam satuan <b>kbps</b> (misal: 102400 untuk 100 Mbps).</li>
                      <li><b>SIR:</b> Kecepatan minimum yang dijamin.</li>
                      <li><b>PIR:</b> Kecepatan maksimum (Burst).</li>
                  </ul>
              </div>
          );
      }
      if (toolMode === 'service') {
          return (
              <div className="bg-green-50 p-4 rounded-xl border border-green-100 text-xs text-green-800 leading-relaxed animate-fadeIn">
                  <h4 className="font-bold mb-1 flex items-center"><Zap className="w-3 h-3 mr-1"/> Tutorial: Add Service</h4>
                  <p>Fitur ini digunakan untuk menambah layanan (VLAN kedua) ke ONU yang sudah terdaftar tanpa menghapus konfigurasi lama.</p>
                  <ul className="list-disc ml-4 mt-2 font-medium">
                      <li>Pastikan <b>ONU ID</b> di form Parameter sudah benar.</li>
                      <li><b>Gemport:</b> Biasanya gunakan angka 2 atau lebih jika 1 sudah terpakai.</li>
                      <li><b>Service Port:</b> Gunakan ID unik (cek Global Service Port).</li>
                  </ul>
              </div>
          );
      }
      if (toolMode === 'onu-type') {
          return (
              <div className="bg-red-50 p-4 rounded-xl border border-red-100 text-xs text-red-800 leading-relaxed animate-fadeIn">
                  <h4 className="font-bold mb-1 flex items-center"><PlusSquare className="w-3 h-3 mr-1"/> Tutorial: Manage ONU Type</h4>
                  <p>ONU Type adalah profil model modem yang diizinkan oleh OLT. Jika tipe modem tidak terdaftar, ONU tidak bisa di-provisioning.</p>
                  <ul className="list-disc ml-4 mt-2 font-medium">
                      <li><b>Nama:</b> Biasanya brand-model (misal: HG6243C atau F609).</li>
                      <li><b>Saran:</b> Jangan hapus tipe yang sedang digunakan oleh pelanggan aktif.</li>
                  </ul>
              </div>
          );
      }
      return null;
  };
  
  const fetchProfiles = async () => { 
    setIsSyncing(true); 
    const backendUrl = getBackendUrl(); 
    const runQuery = async (cmd) => { 
        try { 
            const res = await fetch(`${backendUrl}/query`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...oltCreds, command: cmd }) }); 
            const json = await res.json(); 
            if (json.success && !json.output.includes("%Error") && json.output.length > 5) return json.output; 
            return null; 
        } catch (e) { return null; } 
    }; 
    
    const parseOutput = (t) => { 
        if (!t) return []; 
        const l = t.split('\n'); 
        const r = []; 
        l.forEach(line => { 
            const tr = line.trim(); 
            // Parsing T-CONT / Traffic
            if (tr.toLowerCase().includes("profile name") || tr.toLowerCase().includes("name:")) { 
                const parts = tr.split(":"); 
                if (parts[1]) r.push(parts[1].trim()); 
            } 
            // Parsing ONU Type
            if (tr.toLowerCase().includes("onu type name")) { 
                const parts = tr.split(":"); 
                if (parts[1]) r.push(parts[1].trim()); 
            }
        }); 
        return [...new Set(r)].filter(Boolean); 
    }; 
    
    const fetchWithFallback = async (cl) => { for (const c of cl) { const r = await runQuery(c); if (r) return r; } return ""; }; 
    
    try { 
        // 1. Sync ONU Types (Special)
        const pm = await loadOnuTypes(true);
        
        // 2. Sync T-CONT
        const rt = await fetchWithFallback(['show gpon profile tcont', 'show gpon tcont-profile', 'show tcont-profile']); 
        const pt = parseOutput(rt); 
        if (pt.length) setTcontProfiles(pt); 
        
        // 3. Sync Traffic
        const rtr = await fetchWithFallback(['show gpon profile traffic', 'show traffic-profile', 'show gpon traffic-profile']); 
        const ptr = parseOutput(rtr); 
        if (ptr.length) setTrafficProfiles(ptr); 
        
        // 4. Save to Database
        if (pm.length || pt.length || ptr.length) { 
            await fetch(`${backendUrl}/profiles/sync`, { 
                method: 'POST', 
                headers: {'Content-Type':'application/json'}, 
                body: JSON.stringify({
                    modem: pm.length ? pm : undefined, 
                    tcont: pt.length ? pt : undefined, 
                    traffic: ptr.length ? ptr : undefined
                }) 
            }); 
            alert("Sync Profil OLT Berhasil!"); 
        } else {
            alert("Gagal menarik data. Pastikan koneksi OLT lancar.");
        }
    } catch (e) { alert(e.message); } 
    finally { setIsSyncing(false); } 
  };

  const renderLeftForm = () => (
      <div className="xl:col-span-4 space-y-6">
        <div className="bg-white p-6 rounded-2xl shadow-sm border border-slate-200">
           <div className="flex justify-between items-center mb-6">
               <h3 className="font-bold text-slate-800 flex items-center"><Settings className="w-5 h-5 mr-2 text-cyan-600"/> Parameter</h3>
               <div className="flex bg-slate-100 p-1 rounded-lg">
                   <button onClick={()=>setIsBulkMode(false)} className={`px-3 py-1 text-xs font-bold rounded-md transition-all ${!isBulkMode ? 'bg-white shadow text-cyan-600' : 'text-slate-500'}`}>Single</button>
                   <button onClick={()=>setIsBulkMode(true)} className={`px-3 py-1 text-xs font-bold rounded-md transition-all ${isBulkMode ? 'bg-white shadow text-purple-600' : 'text-slate-500'}`}>Bulk</button>
               </div>
           </div>

           <div className="space-y-5">
             <div className="bg-slate-5 p-4 rounded-xl border border-slate-200">
                <div className="flex justify-between items-center mb-2"><label className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Lokasi Interface (Base)</label><span className="text-[10px] text-cyan-600 font-mono bg-cyan-50 px-2 py-0.5 rounded">GPON</span></div>
                <div className="flex gap-2">
                   {['rack','shelf','slot','port'].map(f => (
                     <div key={f} className="flex-1 text-center"><input value={config?.[f] || ''} onChange={e=>setLocalConfig({...config, [f]:e.target.value})} className="w-full text-center p-2 rounded-lg border border-slate-300 font-bold text-slate-700 focus:ring-2 focus:ring-cyan-500 outline-none text-sm"/><span className="text-[9px] uppercase text-slate-400 mt-1 block">{f}</span></div>
                   ))}
                </div>
             </div>

             {!isBulkMode ? (
                 <div className="space-y-3 animate-fadeIn">
                    <div className="relative">
                        <label className="text-xs font-bold text-blue-600 uppercase flex items-center justify-between">
                           Cari Data Pelanggan (Billing)
                           {isSearching && <RefreshCw className="w-3 h-3 animate-spin"/>}
                        </label>
                        <div className="relative mt-1">
                            <input 
                                value={customerSearch} 
                                onChange={e => handleCustomerSearch(e.target.value)} 
                                className="w-full p-2.5 border border-blue-200 rounded-lg text-sm bg-blue-50 focus:bg-white outline-none" 
                                placeholder="Ketik Nama / User / SN..."
                            />
                            {customerResults.length > 0 && (
                                <div className="absolute z-50 left-0 right-0 mt-1 bg-white border border-slate-200 rounded-xl shadow-xl max-h-60 overflow-y-auto">
                                    {customerResults.map(c => (
                                        <button 
                                            key={c.id} 
                                            onClick={() => selectCustomer(c)}
                                            className="w-full text-left px-4 py-3 hover:bg-blue-50 border-b border-slate-50 last:border-0 transition-colors"
                                        >
                                            <div className="font-bold text-slate-800 text-sm">{c.name}</div>
                                            <div className="text-[10px] text-slate-500 flex gap-2">
                                                <span>User: {c.pppoe_username || c.username}</span>
                                                {c.onu_sn && <span className="text-blue-600">SN: {c.onu_sn}</span>}
                                            </div>
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                    </div>

                    <div className="pt-2 flex items-center gap-2">
                        <div className="h-px bg-slate-200 flex-1"></div>
                        <span className="text-[9px] font-bold text-slate-400 uppercase">ATAU INPUT MANUAL</span>
                        <div className="h-px bg-slate-200 flex-1"></div>
                    </div>

                    <div><label className="text-xs font-bold text-slate-500 uppercase">Serial Number (SN)</label><input value={config?.sn || ''} onChange={e=>setLocalConfig({...config, sn:e.target.value})} className="w-full mt-1 p-2.5 border border-slate-300 rounded-lg font-mono text-sm bg-yellow-50 focus:bg-white focus:ring-2 focus:ring-yellow-400 outline-none uppercase" placeholder="ZTEGC..."/></div>
                    <div><label className="text-xs font-bold text-slate-500 uppercase">Nama Pelanggan</label><input value={config?.name || ''} onChange={e=>setLocalConfig({...config, name:e.target.value})} className="w-full mt-1 p-2.5 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-cyan-500 outline-none" placeholder="Nama Pelanggan"/></div>
                    <div><label className="text-xs font-bold text-slate-500 uppercase">No WhatsApp</label><input value={config?.wa || ''} onChange={e=>setLocalConfig({...config, wa:e.target.value})} className="w-full mt-1 p-2.5 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-green-500 outline-none" placeholder="628..."/></div>
                 </div>
             ) : (
                 <div className="space-y-3 animate-fadeIn">
                     <div>
                         <label className="text-xs font-bold text-purple-600 uppercase flex items-center mb-1"><FileText className="w-3 h-3 mr-1"/> Data Bulk</label>
                         <textarea value={bulkInput || ''} onChange={e=>setBulkInput(e.target.value)} className="w-full h-32 p-2 border border-purple-200 rounded-lg text-xs font-mono focus:ring-2 focus:ring-purple-500 outline-none resize-none" placeholder={"ZTEGC1234567 Pelanggan_A 200\n..."}/>
                     </div>
                 </div>
             )}

             <div className="grid grid-cols-2 gap-4 pt-2 border-t border-slate-100">
                 <div>
                    <label className="text-xs font-bold text-slate-500 uppercase flex justify-between items-center mb-1">
                        {isBulkMode ? 'Start ONU ID' : 'ONU ID'}
                        {!isBulkMode && (
                            <button onClick={handleNextOnuIndex} className="text-[9px] bg-blue-50 text-blue-600 px-1.5 py-0.5 rounded border border-blue-100 font-black hover:bg-blue-100">AUTO</button>
                        )}
                    </label>
                    <input type="number" value={config?.onuIndex || ''} onChange={e=>setLocalConfig({...config, onuIndex:e.target.value})} className="w-full p-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-cyan-500 outline-none"/>
                 </div>
                 <div><label className="text-xs font-bold text-slate-500 uppercase mb-1 block">{isBulkMode ? 'Default VLAN' : 'VLAN ID'}</label><input type="number" value={config?.vlanService || ''} onChange={e=>setLocalConfig({...config, vlanService:e.target.value})} className="w-full p-2 border border-slate-300 rounded-lg text-sm bg-blue-50 focus:ring-2 focus:ring-blue-400 outline-none"/></div>
             </div>
             
             <div>
                <label className="text-xs font-bold text-slate-500 uppercase block mb-1">{isBulkMode ? 'Start Global Service Port (Ref Only)' : 'Global Service Port (Ref Only)'}</label>
                <div className="flex gap-2">
                    <input type="number" value={config?.servicePortId || ''} onChange={e=>setLocalConfig({...config, servicePortId:e.target.value})} className="w-full p-2 border border-slate-300 rounded-lg text-sm bg-blue-50 focus:ring-2 focus:ring-blue-400 outline-none font-bold text-blue-700" placeholder="1000"/>
                    <button onClick={handleAutoServicePort} className="px-3 py-1 bg-blue-100 text-blue-700 rounded-lg font-bold text-xs hover:bg-blue-200">Auto</button>
                </div>
             </div>

             {!isBulkMode && (
                <div className="pt-3 border-t border-slate-100 animate-fadeIn bg-slate-50 p-3 rounded-xl border border-slate-200">
                    <label className="text-xs font-bold text-indigo-600 uppercase block mb-3 flex items-center gap-2">
                        <Globe className="w-4 h-4" /> PPPoE + Mikrotik API
                    </label>
                    <div className="grid grid-cols-1 gap-3">
                        <div className="grid grid-cols-2 gap-2">
                            <input value={config?.pppoeUser || ''} onChange={e=>setLocalConfig({...config, pppoeUser:e.target.value})} className="w-full p-2 border border-slate-300 rounded-lg text-xs focus:ring-2 focus:ring-indigo-500 outline-none" placeholder="Username PPPoE"/>
                            <input value={config?.pppoePass || ''} onChange={e=>setLocalConfig({...config, pppoePass:e.target.value})} className="w-full p-2 border border-slate-300 rounded-lg text-xs focus:ring-2 focus:ring-indigo-500 outline-none" placeholder="Password PPPoE"/>
                        </div>
                        {config?.pppoeUser && (
                            <div>
                                <label className="text-[10px] font-bold text-slate-500 uppercase block mb-1">Pilih Mikrotik Profile</label>
                                {mikrotikProfiles.length > 0 ? (
                                    <select value={config?.pppoeProfile || 'default'} onChange={e=>setLocalConfig({...config, pppoeProfile:e.target.value})} className="w-full p-2 border border-indigo-200 bg-indigo-50 rounded-lg text-xs outline-none">
                                        {mikrotikProfiles.map((p, i) => <option key={i} value={p}>{p}</option>)}
                                    </select>
                                ) : (
                                    <input value={config?.pppoeProfile || ''} onChange={e=>setLocalConfig({...config, pppoeProfile:e.target.value})} className="w-full p-2 border border-indigo-200 bg-indigo-50 rounded-lg text-xs outline-none" placeholder="default"/>
                                )}
                            </div>
                        )}
                    </div>
                </div>
             )}

             {!isBulkMode && (
                <div className="pt-3 border-t border-slate-100 animate-fadeIn">
                    <div className="flex items-center justify-between mb-2">
                        <label className="text-xs font-bold text-slate-500 uppercase flex items-center gap-2">
                            <MapPin className="w-4 h-4 text-red-500" /> Lokasi (Map)
                        </label>
                        <button onClick={getUserLocation} className="text-[10px] bg-red-50 text-red-600 font-bold px-2 py-1 rounded border border-red-100 hover:bg-red-100 transition-colors">
                            Ambil GPS Saat Ini
                        </button>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                        <input type="number" value={config?.lat || ''} onChange={e=>setLocalConfig({...config, lat:e.target.value})} className="w-full p-2 border border-slate-300 rounded-lg text-xs focus:ring-2 focus:ring-red-500 outline-none" placeholder="Latitude (mis: -6.2)"/>
                        <input type="number" value={config?.lng || ''} onChange={e=>setLocalConfig({...config, lng:e.target.value})} className="w-full p-2 border border-slate-300 rounded-lg text-xs focus:ring-2 focus:ring-red-500 outline-none" placeholder="Longitude (mis: 106.8)"/>
                    </div>
                </div>
             )}

           </div>
        </div>
        
        <div className="bg-white p-6 rounded-2xl shadow-sm border border-slate-200">
            <div className="flex items-center justify-between mb-5">
                <h3 className="font-bold text-slate-800 flex items-center"><Zap className="w-5 h-5 mr-2 text-purple-600"/> Profil Layanan</h3>
                <button onClick={fetchProfiles} disabled={isSyncing} className="bg-purple-100 text-purple-600 px-3 py-1 rounded-lg text-xs font-bold hover:bg-purple-200 transition-colors flex items-center">
                    {isSyncing ? <RefreshCw className="w-3 h-3 animate-spin"/> : <DownloadCloud className="w-3 h-3 mr-1.5 font-bold"/>} {isSyncing ? '' : 'Sync OLT'}
                </button>
            </div>
            
            <div className="space-y-4">
                <div>
                    <label className="text-[10px] font-bold text-slate-500 uppercase tracking-widest block mb-2">Tipe Modem</label>
                    <div className="relative group">
                        <select 
                            value={modemTypes.includes(config?.onuType) ? config.onuType : (config?.onuType ? 'manual' : '')} 
                            onChange={e => {
                                const v = e.target.value;
                                if (v !== 'manual') setParentConfig({ ...config, onuType: v });
                            }}
                            className="w-full p-2.5 border border-slate-200 rounded-xl font-bold text-slate-700 bg-slate-50 focus:ring-2 focus:ring-purple-500 focus:border-purple-500 outline-none transition-all pr-10 appearance-none text-sm"
                        >
                            <option value="">-- Pilih Tipe Modem --</option>
                            {modemTypes.map((t, i) => <option key={i} value={t}>{t}</option>)}
                            <option value="manual">--- Input Manual / Custom ---</option>
                        </select>
                        <Sliders className="absolute right-3 top-3 w-4 h-4 text-slate-400 pointer-events-none"/>
                    </div>
                    {(!modemTypes.includes(config?.onuType) || config?.onuType === 'manual' || !config?.onuType) && (
                        <input 
                            type="text"
                            value={config?.onuType === 'manual' ? '' : (config?.onuType || '')}
                            onChange={e => setParentConfig({ ...config, onuType: e.target.value })}
                            className="w-full mt-2 p-2.5 border border-purple-200 bg-purple-50 rounded-xl text-sm font-bold text-purple-700 focus:ring-2 focus:ring-purple-500 outline-none animate-fadeIn"
                            placeholder="Ketik tipe modem manual di sini..."
                        />
                    )}
                </div>

                <div className="grid grid-cols-2 gap-4">
                    <div>
                        <label className="text-[10px] font-bold text-slate-500 uppercase tracking-widest block mb-2">T-CONT (Upload)</label>
                        <select value={config?.tcontProfile || ''} onChange={e=>setParentConfig({...config, tcontProfile:e.target.value})} className="w-full p-2.5 border border-slate-200 rounded-xl font-bold text-slate-700 bg-slate-50 focus:ring-2 focus:ring-blue-500 outline-none text-sm">
                            <option value="default">default</option>
                            {tcontProfiles.map((p,i)=><option key={i} value={p}>{p}</option>)}
                        </select>
                    </div>
                    <div>
                        <label className="text-[10px] font-bold text-slate-500 uppercase tracking-widest block mb-2">Traffic (Down)</label>
                        <select value={config?.trafficProfile || ''} onChange={e=>setParentConfig({...config, trafficProfile:e.target.value})} className="w-full p-2.5 border border-slate-200 rounded-xl font-bold text-slate-700 bg-slate-50 focus:ring-2 focus:ring-blue-500 outline-none text-sm">
                            <option value="default">default</option>
                            {trafficProfiles.map((p,i)=><option key={i} value={p}>{p}</option>)}
                        </select>
                    </div>
                </div>

                <div className="pt-2 border-t border-slate-100">
                    <label className="text-xs font-bold text-slate-500 uppercase mb-2 block flex items-center gap-2">
                        <Zap className="w-3 h-3 text-amber-500" /> Metode Tagging VLAN
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                        <button 
                            onClick={() => setLocalConfig({...config, vlanMode: 'both'})}
                            className={`p-2.5 rounded-xl border text-[10px] font-black uppercase tracking-widest transition-all ${config?.vlanMode === 'both' || !config?.vlanMode ? 'bg-indigo-600 border-indigo-600 text-white shadow-lg' : 'bg-slate-50 border-slate-200 text-slate-400 hover:border-slate-300'}`}
                        >
                            Tag OLT & Modem
                        </button>
                        <button 
                            onClick={() => setLocalConfig({...config, vlanMode: 'olt_only'})}
                            className={`p-2.5 rounded-xl border text-[10px] font-black uppercase tracking-widest transition-all ${config?.vlanMode === 'olt_only' ? 'bg-indigo-600 border-indigo-600 text-white shadow-lg' : 'bg-slate-50 border-slate-200 text-slate-400 hover:border-slate-300'}`}
                        >
                            Tag OLT Saja
                        </button>
                    </div>
                    <p className="text-[9px] text-slate-400 mt-2 italic">
                        {config?.vlanMode === 'olt_only' ? '* WAN Modem akan dibuat Untagged (Transparent)' : '* WAN Modem akan menggunakan VLAN Tagging'}
                    </p>
                </div>
            </div>
        </div>
      </div>
  );

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-8 animate-fadeIn">
      {/* Tampilkan Form Kiri untuk Tab Direct dan Generator */}
      {(currentTab === 'direct' || currentTab === 'generator') && renderLeftForm()}

      {/* KANAN: EKSEKUSI / AREA UTAMA */}
      <div className={`${(currentTab === 'direct' || currentTab === 'generator') ? 'xl:col-span-8' : 'xl:col-span-12'} space-y-6`}>
        
        {/* TAB 1: EKSEKUSI LANGSUNG */}
        {currentTab === 'direct' && (
           <div className="space-y-6 animate-fadeIn">
              <div className="bg-white p-5 rounded-2xl shadow-sm border border-slate-200">
                  <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-end">
                      <div className="md:col-span-4"><label className="text-xs font-bold text-slate-400 uppercase block mb-1">Target IP OLT</label><input value={oltCreds?.ip || ''} onChange={e=>setOltCreds({...oltCreds, ip:e.target.value})} className="w-full p-2.5 border rounded-lg font-mono text-sm bg-slate-50" placeholder="IP Address"/></div>
                      <div className="md:col-span-3"><label className="text-xs font-bold text-slate-400 uppercase block mb-1">Username</label><input value={oltCreds?.username || ''} onChange={e=>setOltCreds({...oltCreds, username:e.target.value})} className="w-full p-2.5 border rounded-lg text-sm" placeholder="User"/></div>
                      <div className="md:col-span-3"><label className="text-xs font-bold text-slate-400 uppercase block mb-1">Password</label><input type="password" value={oltCreds?.password || ''} onChange={e=>setOltCreds({...oltCreds, password:e.target.value})} className="w-full p-2.5 border rounded-lg text-sm" placeholder="Pass"/></div>
                      <div className="md:col-span-2"><label className="text-xs font-bold text-slate-400 uppercase block mb-1">Port</label><input value={oltCreds?.port || ''} onChange={e=>setOltCreds({...oltCreds, port:e.target.value})} className="w-full p-2.5 border rounded-lg text-sm text-center" placeholder="23"/></div>
                   </div>
              </div>

              <button 
                  onClick={isBulkMode ? runBulkProvision : runSingleProvision} 
                  disabled={isProvisioning || (!isBulkMode && !config?.sn) || (isBulkMode && !bulkInput)} 
                  className={`w-full py-4 rounded-2xl font-bold text-white shadow-lg transition-all flex items-center justify-center transform active:scale-[0.99] ${
                      isProvisioning ? 'bg-slate-400 cursor-not-allowed' : 
                      isBulkMode ? 'bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-500 hover:to-pink-500' :
                      'bg-gradient-to-r from-blue-600 to-cyan-600 hover:from-blue-500 hover:to-cyan-500'
                  }`}
              >
                  {isProvisioning ? (
                     <><RefreshCw className="w-5 h-5 animate-spin mr-3"/> {isBulkMode ? `Memproses ${bulkProgress.current}/${bulkProgress.total}...` : "Sedang Memproses..."}</>
                  ) : (
                     <><Zap className="w-5 h-5 mr-3"/> {isBulkMode ? "EKSEKUSI BULK PROVISIONING" : "EKSEKUSI PROVISIONING"}</>
                  )}
              </button>

              <div className="bg-slate-900 rounded-2xl p-5 h-[400px] flex flex-col border border-slate-800 shadow-inner">
                 <div className="flex-1 overflow-y-auto font-mono text-xs custom-scrollbar space-y-1">
                    {logs.map((l,i) => (<div key={i} className={`break-all ${l.includes('ERROR')||l.includes('❌')||l.includes('%Code')?'text-red-400':l.includes('EXEC')||l.includes('Mikrotik')?'text-cyan-400':'text-green-400'}`}>{l}</div>))}
                 </div>
              </div>
           </div>
        )}

        {/* TAB 2: SCRIPT GENERATOR */}
        {currentTab === 'generator' && (
            <div className="bg-slate-900 rounded-2xl p-6 h-[600px] overflow-auto font-mono text-sm text-cyan-300 shadow-xl border border-slate-700 leading-relaxed animate-fadeIn">
                <div className="text-slate-500 text-xs mb-4 pb-2 border-b border-slate-700 flex justify-between items-center">
                    <span>Preview Script untuk Copy/Paste Manual ke OLT:</span>
                    <button 
                        onClick={() => { navigator.clipboard.writeText(script); alert("Script tersalin ke clipboard!"); }}
                        className="bg-slate-800 hover:bg-slate-700 text-white px-3 py-1 rounded flex items-center"
                    >
                        <FileText className="w-3 h-3 mr-1"/> Copy
                    </button>
                </div>
                {script.split('\n').map((l,i)=><div key={i}>{l||'\u00A0'}</div>)}
            </div>
        )}

        {/* TAB 4: RIWAYAT PROVISIONING */}
        {currentTab === 'history' && (
            <div className="bg-white rounded-[32px] shadow-sm border border-slate-100 overflow-hidden animate-fadeIn">
                <div className="p-8 border-b border-slate-100 flex justify-between items-center bg-slate-50/50">
                    <div>
                        <h3 className="text-xl font-black text-slate-800 flex items-center tracking-tight">
                            <Activity className="w-6 h-6 mr-3 text-indigo-600"/> Riwayat Eksekusi
                        </h3>
                        <p className="text-xs text-slate-400 font-bold mt-1 uppercase tracking-widest">Daftar aktivitas provisioning terbaru</p>
                    </div>
                    <div className="flex items-center bg-white border border-slate-200 rounded-2xl px-4 py-2 w-72 shadow-sm">
                        <Search className="w-4 h-4 text-slate-400 mr-2"/>
                        <input 
                            value={historySearch}
                            onChange={e=>setHistorySearch(e.target.value)}
                            placeholder="Cari Nama/SN/PPPoE..." 
                            className="bg-transparent text-sm font-bold text-slate-700 outline-none w-full"
                        />
                    </div>
                </div>

                <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                        <thead>
                            <tr className="bg-slate-50/80 text-slate-500 text-[10px] font-black uppercase tracking-widest">
                                <th className="px-8 py-5 border-b border-slate-100">Waktu</th>
                                <th className="px-8 py-5 border-b border-slate-100">Pelanggan / SN</th>
                                <th className="px-8 py-5 border-b border-slate-100">Lokasi Fisik (R/S/S/P)</th>
                                <th className="px-8 py-5 border-b border-slate-100">User Login</th>
                                <th className="px-8 py-5 border-b border-slate-100 text-right">Status</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                            {provisioningHistory
                                .filter(h => 
                                    h.name?.toLowerCase().includes(historySearch.toLowerCase()) || 
                                    h.sn?.toLowerCase().includes(historySearch.toLowerCase()) ||
                                    h.pppoe?.toLowerCase().includes(historySearch.toLowerCase())
                                )
                                .slice(0, 50)
                                .map((h, i) => (
                                <tr key={i} className="hover:bg-slate-50 transition-colors group">
                                    <td className="px-8 py-5">
                                        <div className="text-sm font-bold text-slate-700">{new Date(h.id || Date.now()).toLocaleDateString('id-ID')}</div>
                                        <div className="text-[10px] text-slate-400 font-medium">{new Date(h.id || Date.now()).toLocaleTimeString()}</div>
                                    </td>
                                    <td className="px-8 py-5">
                                        <div className="text-sm font-black text-slate-800">{h.name || 'Unknown'}</div>
                                        <div className="text-[10px] text-indigo-500 font-mono font-bold tracking-tight">{h.sn || '-'}</div>
                                    </td>
                                    <td className="px-8 py-5">
                                        <span className="px-3 py-1.5 bg-slate-100 rounded-xl text-[11px] font-black text-slate-600 border border-slate-200">
                                            {h.rack}/{h.shelf}/{h.slot}/{h.port}:{h.index || '0'}
                                        </span>
                                    </td>
                                    <td className="px-8 py-5">
                                        <div className="flex items-center gap-2">
                                            <div className="w-2 h-2 rounded-full bg-emerald-500"></div>
                                            <span className="text-xs font-bold text-slate-600 capitalize">admin</span>
                                        </div>
                                    </td>
                                    <td className="px-8 py-5 text-right">
                                        <span className="px-4 py-1.5 bg-emerald-50 text-emerald-600 rounded-full text-[10px] font-black uppercase tracking-widest">BERHASIL</span>
                                    </td>
                                </tr>
                            ))}
                            {provisioningHistory.length === 0 && (
                                <tr>
                                    <td colSpan="5" className="px-8 py-20 text-center">
                                        <div className="flex flex-col items-center opacity-30">
                                            <Activity className="w-12 h-12 mb-4"/>
                                            <p className="text-sm font-bold uppercase tracking-widest">Belum ada riwayat provisioning</p>
                                        </div>
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>
            </div>
        )}
        {/* TAB 3: TOOLS (VLAN/PROFILE) */}
        {currentTab === 'tools' && (
            <div className="space-y-6 animate-fadeIn max-w-4xl mx-auto">
                <div className="bg-white p-6 rounded-2xl shadow-sm border border-slate-100">
                    <h3 className="font-bold mb-4 text-slate-800 flex items-center"><PlusSquare className="w-5 h-5 mr-2 text-blue-600"/> Create Resources</h3>
                    <div className="flex gap-2 mb-6 border-b border-slate-100 pb-4">
                        <button onClick={()=>setToolMode('vlan')} className={`px-4 py-2 rounded-lg text-sm font-bold flex items-center ${toolMode==='vlan'?'bg-blue-50 text-blue-600':'text-slate-500'}`}><Network className="w-4 h-4 mr-2"/> VLAN</button>
                        <button onClick={()=>setToolMode('profile')} className={`px-4 py-2 rounded-lg text-sm font-bold flex items-center ${toolMode==='profile'?'bg-purple-50 text-purple-600':'text-slate-500'}`}><Box className="w-4 h-4 mr-2"/> Profiles</button>
                        <button onClick={()=>setToolMode('onu-type')} className={`px-4 py-2 rounded-lg text-sm font-bold flex items-center ${toolMode==='onu-type'?'bg-red-50 text-red-600':'text-slate-500'}`}><PlusSquare className="w-4 h-4 mr-2"/> ONU Types</button>
                        <button onClick={()=>setToolMode('service')} className={`px-4 py-2 rounded-lg text-sm font-bold flex items-center ${toolMode==='service'?'bg-green-50 text-green-600':'text-slate-500'}`}><Zap className="w-4 h-4 mr-2"/> Add Service</button>
                        <button onClick={()=>setToolMode('list')} className={`px-4 py-2 rounded-lg text-sm font-bold flex items-center ${toolMode==='list'?'bg-amber-50 text-amber-600':'text-slate-500'}`}><FileText className="w-4 h-4 mr-2"/> List Profiles</button>
                    </div>
                    
                    <div className="space-y-4">
                        {toolMode === 'vlan' && <div className="grid grid-cols-2 gap-4"><div><label className="text-xs font-bold text-slate-500 uppercase block mb-1">VLAN ID</label><input value={vlanForm.id} onChange={e=>setVlanForm({...vlanForm, id:e.target.value})} className="w-full p-2 border rounded-lg" placeholder="100"/></div><div><label className="text-xs font-bold text-slate-500 uppercase block mb-1">VLAN Name</label><input value={vlanForm.name} onChange={e=>setVlanForm({...vlanForm, name:e.target.value})} className="w-full p-2 border rounded-lg" placeholder="INTERNET"/></div></div>}
                        
                        {toolMode === 'profile' && <><div><label className="text-xs font-bold text-slate-500 uppercase block mb-1">Tipe Profil</label><div className="flex gap-4"><label className="flex items-center"><input type="radio" name="ptype" checked={profileForm.type==='tcont'} onChange={()=>setProfileForm({...profileForm, type:'tcont'})} className="mr-2"/> T-CONT</label><label className="flex items-center"><input type="radio" name="ptype" checked={profileForm.type==='traffic'} onChange={()=>setProfileForm({...profileForm, type:'traffic'})} className="mr-2"/> Traffic</label></div></div><div><label className="text-xs font-bold text-slate-500 uppercase block mb-1">Nama Profil</label><input value={profileForm.name} onChange={e=>setProfileForm({...profileForm, name:e.target.value})} className="w-full p-2 border rounded-lg" placeholder="UP-200M"/></div><div className="grid grid-cols-2 gap-4"><div><label className="text-xs font-bold text-slate-500 uppercase block mb-1">{profileForm.type==='tcont'?'Max BW':'SIR'}</label><input value={profileForm.val1} onChange={e=>setProfileForm({...profileForm, val1:e.target.value})} className="w-full p-2 border rounded-lg"/></div>{profileForm.type==='traffic'&&<div><label className="text-xs font-bold text-slate-500 uppercase block mb-1">PIR</label><input value={profileForm.val2} onChange={e=>setProfileForm({...profileForm, val2:e.target.value})} className="w-full p-2 border rounded-lg"/></div>}</div></>}

                        {toolMode === 'onu-type' && (
                            <div className="space-y-4 animate-fadeIn">
                                <div className="bg-slate-50 p-4 rounded-xl border border-slate-200">
                                    <label className="text-[10px] font-bold text-slate-500 uppercase block mb-1">Tambah ONU Type Baru</label>
                                    <div className="flex gap-2">
                                        <input value={newOnuTypeName} onChange={e=>setNewOnuTypeName(e.target.value)} className="flex-1 p-2 border rounded-lg text-sm" placeholder="Contoh: F660-V8" />
                                        <button onClick={createOnuType} disabled={isProvisioning || !newOnuTypeName} className="bg-red-600 text-white px-4 py-2 rounded-lg text-sm font-bold shadow-sm hover:bg-red-700">Tambah</button>
                                    </div>
                                </div>
                                <div className="border rounded-xl bg-white overflow-hidden">
                                     <table className="w-full text-xs">
                                        <thead className="bg-slate-100 text-slate-600 font-bold border-b">
                                            <tr>
                                                <th className="p-2 text-left pl-3">Nama ONU Type</th>
                                                <th className="p-2 text-right pr-3">Aksi</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100">
                                            {modemTypes.map((t,i) => (
                                                <tr key={i} className="hover:bg-slate-50">
                                                    <td className="p-2 pl-3 font-semibold text-slate-700">{t}</td>
                                                    <td className="p-2 text-right pr-3 space-x-2">
                                                        <button onClick={()=>fetchOnuTypeDetail(t)} className="text-blue-500 hover:bg-blue-50 p-1 rounded" title="Detail"><Eye className="w-4 h-4"/></button>
                                                        <button onClick={()=>deleteOnuType(t)} className="text-red-500 hover:bg-red-50 p-1 rounded" title="Hapus"><Trash2 className="w-4 h-4"/></button>
                                                    </td>
                                                </tr>
                                            ))}
                                            {modemTypes.length === 0 && <tr><td colSpan="2" className="p-4 text-center text-slate-400 italic">Pencarian tipe modem...</td></tr>}
                                        </tbody>
                                     </table>
                                </div>

                                {selectedOnuTypeDetail && (
                                    <div className="mt-4 p-4 bg-slate-900 rounded-xl border border-slate-700 animate-fadeIn relative">
                                        <button onClick={()=>setSelectedOnuTypeDetail(null)} className="absolute top-2 right-2 text-slate-400 hover:text-white text-xs font-bold">TUTUP</button>
                                        <div className="text-[10px] text-cyan-400 font-bold mb-2 uppercase tracking-widest border-b border-slate-700 pb-1 flex items-center">
                                            <Info className="w-3 h-3 mr-1"/> Detail Tipe: {selectedOnuTypeDetail.name}
                                        </div>
                                        <pre className="text-[10px] text-slate-300 font-mono whitespace-pre-wrap leading-relaxed custom-scrollbar max-h-48 overflow-auto">
                                            {selectedOnuTypeDetail.raw}
                                        </pre>
                                    </div>
                                )}
                            </div>
                        )}
                        
                        {toolMode === 'service' && (
                            <div className="space-y-3">
                                <div className="grid grid-cols-2 gap-4">
                                    <div>
                                        <label className="text-xs font-bold text-slate-500 uppercase block mb-1">Gemport</label>
                                        <input value={serviceForm.gemport} onChange={e=>setServiceForm({...serviceForm, gemport:e.target.value})} className="w-full p-2 border rounded-lg"/>
                                    </div>
                                    <div>
                                        <label className="text-xs font-bold text-slate-500 uppercase block mb-1">T-CONT</label>
                                        <input value={serviceForm.tcont} onChange={e=>setServiceForm({...serviceForm, tcont:e.target.value})} className="w-full p-2 border rounded-lg"/>
                                    </div>
                                </div>
                                <div className="grid grid-cols-2 gap-4">
                                    <div>
                                        <label className="text-xs font-bold text-slate-500 uppercase block mb-1">Service Port</label>
                                        <input value={serviceForm.servicePort} onChange={e=>setServiceForm({...serviceForm, servicePort:e.target.value})} className="w-full p-2 border rounded-lg"/>
                                    </div>
                                    <div>
                                        <label className="text-xs font-bold text-slate-500 uppercase block mb-1">VLAN</label>
                                        <input value={serviceForm.vlan} onChange={e=>setServiceForm({...serviceForm, vlan:e.target.value})} className="w-full p-2 border rounded-lg"/>
                                    </div>
                                </div>
                                <div>
                                    <label className="text-xs font-bold text-slate-500 uppercase block mb-1">Traffic</label>
                                    <select value={serviceForm.traffic} onChange={e=>setServiceForm({...serviceForm, traffic:e.target.value})} className="w-full p-2 border rounded-lg text-sm">
                                        {trafficProfiles.map((p,i)=><option key={i} value={p}>{p}</option>)}
                                    </select>
                                </div>
                            </div>
                        )}
                        
                        {toolMode === 'list' && (
                            <div className="space-y-4 animate-fadeIn">
                                <div className="flex justify-between items-center bg-amber-50 p-3 rounded-xl border border-amber-100 mb-2">
                                    <div className="text-[10px] text-amber-800 font-bold uppercase">Database Profiles (T-CONT & Traffic)</div>
                                    <button onClick={fetchProfiles} disabled={isSyncing} className="bg-white px-3 py-1.5 rounded-lg border border-amber-200 text-amber-700 hover:bg-amber-100 flex items-center font-bold text-[10px]">
                                        {isSyncing ? <RefreshCw className="w-3 h-3 animate-spin mr-1.5"/> : <DownloadCloud className="w-3 h-3 mr-1.5"/>} Sync dari OLT Ke Database
                                    </button>
                                </div>
                                <div className="grid grid-cols-2 gap-4 max-h-[300px] overflow-auto custom-scrollbar pr-1">
                                    <div>
                                        <div className="text-[9px] font-black text-slate-400 uppercase mb-2 p-1 bg-slate-100 rounded text-center">T-CONT (UPLOAD)</div>
                                        <div className="space-y-1">
                                            {tcontProfiles.map((p, i) => (
                                                <div key={i} className="p-2 bg-white border border-slate-100 rounded text-[11px] font-mono hover:border-purple-300 transition-colors">{p}</div>
                                            ))}
                                            {tcontProfiles.length === 0 && <div className="text-center text-[10px] text-slate-400 italic py-4">Kosong.</div>}
                                        </div>
                                    </div>
                                    <div>
                                        <div className="text-[9px] font-black text-slate-400 uppercase mb-2 p-1 bg-slate-100 rounded text-center">TRAFFIC (DOWNLOAD)</div>
                                        <div className="space-y-1">
                                            {trafficProfiles.map((p, i) => (
                                                <div key={i} className="p-2 bg-white border border-slate-100 rounded text-[11px] font-mono hover:border-cyan-300 transition-colors">{p}</div>
                                            ))}
                                            {trafficProfiles.length === 0 && <div className="text-center text-[10px] text-slate-400 italic py-4">Kosong.</div>}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        )}
                        
                        {(toolMode !== 'list' && toolMode !== 'onu-type') && (
                            <button onClick={handleToolExecute} disabled={isProvisioning} className="w-full py-3 mt-4 bg-slate-800 text-white rounded-xl font-bold shadow hover:bg-slate-700 flex items-center justify-center">{isProvisioning ? <RefreshCw className="w-4 h-4 animate-spin mr-2"/> : <Zap className="w-4 h-4 mr-2"/>} Eksekusi Perintah</button>
                        )}
                    </div>

                    <div className="mt-6 border-t border-slate-100 pt-6">
                        {renderToolTutorial()}
                    </div>
                </div>
                <div className="bg-slate-900 rounded-2xl p-5 h-[300px] flex flex-col border border-slate-800 shadow-inner">
                    <div className="flex-1 overflow-y-auto font-mono text-xs custom-scrollbar space-y-1">
                        {logs.map((l,i) => (<div key={i} className={`break-all ${l.includes('ERROR')||l.includes('❌')?'text-red-400':l.includes('EXEC')?'text-cyan-400':'text-green-400'}`}>{l}</div>))}
                    </div>
                </div>
            </div>
        )}
      </div>
    </div>
  );
};

export default ProvisioningModule;