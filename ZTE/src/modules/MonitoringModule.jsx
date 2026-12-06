import React, { useState, useEffect, useMemo } from 'react';
import { RefreshCw, Search, Database, Trash2, CheckSquare, Zap, Printer, Filter, Phone, User, Globe, Edit, X, Copy, Terminal, Power, Activity, AlertTriangle } from 'lucide-react';

const MonitoringModule = ({ apiConfig, oltCreds, onProvisionRequest, onBulkProvisionRequest }) => {
  const [activeTab, setActiveTab] = useState('uncfg');
  const [data, setData] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [lastSync, setLastSync] = useState(null);
  const [processingId, setProcessingId] = useState(null);
  
  const [selectedItems, setSelectedItems] = useState([]);
  const [selectedPon, setSelectedPon] = useState('ALL');
  const [syncLoading, setSyncLoading] = useState(false);
  
  // EDIT DATA PELANGGAN STATE
  const [showEditWan, setShowEditWan] = useState(false);
  const [editLoading, setEditLoading] = useState(false);
  const [editingOnu, setEditingOnu] = useState(null);
  const [editData, setEditData] = useState({ name: '', wa_number: '', pppoe_user: '', pppoe_pass: '', vlan: '' });
  
  // DETAILS MODAL STATE
  const [showDetailsModal, setShowDetailsModal] = useState(false);
  const [selectedDetails, setSelectedDetails] = useState(null);
  const [viewMode, setViewMode] = useState('table'); // 'table' or 'raw'

  const parseOltLogs = (text) => {
      if (!text) return [];
      return text.split('\n')
          .map(line => line.trim())
          .filter(line => line.includes(':'))
          .map(line => {
              const parts = line.split(':');
              const key = parts[0].trim();
              const value = parts.slice(1).join(':').trim();
              return { key, value };
          })
          .filter(item => item.key && item.value);
  };

  useEffect(() => {
      if (activeTab === 'registered') loadFromDatabase();
      setSelectedItems([]); 
      setSelectedPon('ALL'); 
  }, [activeTab]);

  const uniquePons = useMemo(() => {
      if (data.length === 0) return [];
      const prefixes = [...new Set(data.map(item => `${item.rack}/${item.shelf}`))];
      const allPons = [];
      prefixes.forEach(prefix => {
          for (let i = 1; i <= 16; i++) {
              allPons.push(`${prefix}/${i}`);
          }
      });
      return allPons.sort((a, b) => {
          const partsA = a.split('/').map(Number);
          const partsB = b.split('/').map(Number);
          for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
              const numA = partsA[i] || 0;
              const numB = partsB[i] || 0;
              if (numA !== numB) return numA - numB;
          }
          return 0;
      });
  }, [data]);

  const handlePrint = () => {
      const printWindow = window.open('', '', 'height=600,width=800');
      let html = `<html><head><title>Laporan ONU - MediaTech</title>`;
      html += `<style>body{font-family:sans-serif;} table{width:100%;border-collapse:collapse;} th,td{border:1px solid #ddd;padding:8px;text-align:left;} th{background-color:#f2f2f2;} .ok{color:green;} .los{color:red;}</style>`;
      html += `</head><body><h1>Laporan Data ONU ${selectedPon !== 'ALL' ? `(PON ${selectedPon})` : '(Semua PON)'}</h1><p>Dicetak pada: ${new Date().toLocaleString()}</p>`;
      html += `<table><thead><tr><th>No</th><th>Interface</th><th>Nama Customer</th><th>WA / PPPoE</th><th>SN Modem</th><th>Status</th><th>Redaman</th><th>VLAN</th></tr></thead><tbody>`;
      
      const targetData = filteredData.length > 0 ? filteredData : data;
      
      targetData.forEach((item, index) => {
          const statusColor = item.phaseState === 'working' ? 'ok' : 'los';
          html += `<tr>
              <td>${index + 1}</td>
              <td>${item.rack}/${item.shelf}/${item.slot}:${item.index}</td>
              <td>${item.name || '-'}</td>
              <td>${item.wa_number || '-'} / ${item.pppoe_user || '-'}</td>
              <td>${item.sn}</td>
              <td class="${statusColor}">${item.phaseState}</td>
              <td>${item.rxPower || '-'}</td>
              <td>${item.vlan || '-'}</td>
          </tr>`;
      });
      
      html += `</tbody></table></body></html>`;
      printWindow.document.write(html);
      printWindow.document.close();
      printWindow.print();
  };

  const toggleSelect = (item) => {
      if (selectedItems.find(i => i.uniqueId === item.uniqueId)) setSelectedItems(prev => prev.filter(i => i.uniqueId !== item.uniqueId));
      else setSelectedItems(prev => [...prev, item]);
  };

  const toggleSelectAll = () => {
      if (selectedItems.length === filteredData.length) setSelectedItems([]);
      else setSelectedItems(filteredData);
  };

  const loadFromDatabase = async () => {
      const backendUrl = apiConfig.url.replace(/\/$/, "");
      try {
          setLoading(true);
          const res = await fetch(`${backendUrl}/onus`);
          const json = await res.json();
          if (Array.isArray(json) && json.length > 0) {
              // Map database fields to UI fields
              const mapped = json.map(d => ({ 
                  ...d, 
                  index: d.onuIndex, // FIXED: Map onuIndex from DB to index for UI display
                  rawDetail: d.raw_config 
              }));
              setData(mapped);
              setLastSync(json[0].last_updated);
              setError('');
          } else setData([]);
      } catch (err) { console.error("Gagal load DB:", err); } finally { setLoading(false); }
  };

  const saveToDatabase = async (onuList) => {
      const backendUrl = apiConfig.url.replace(/\/$/, "");
      try {
          await fetch(`${backendUrl}/onus/sync`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ onus: onuList }) });
          setLastSync(new Date().toLocaleString('id-ID'));
      } catch (err) { console.error(err); }
  };

  const handleDelete = async (item) => {
      if (!confirm(`Hapus ONU ${item.sn}?`)) return;
      setProcessingId(item.uniqueId);
      const backendUrl = apiConfig.url.replace(/\/$/, "");
      try {
          const res = await fetch(`${backendUrl}/onu/delete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...oltCreds, rack: item.rack, shelf: item.shelf, slot: item.slot, onuIndex: item.index, uniqueId: item.uniqueId }) });
          const json = await res.json();
          if (json.success) setData(prev => prev.filter(d => d.uniqueId !== item.uniqueId));
          else alert("Gagal Hapus: " + json.error);
      } catch (e) { alert("Error: " + e.message); } finally { setProcessingId(null); }
  };

  const handleOpenDetails = (item) => {
      setSelectedDetails(item);
      setViewMode('table');
      setShowDetailsModal(true);
      // Jika data masih kosong, otomatis jalankan sync di background
      if (!item.rawDetail || item.rawDetail.length < 50) {
          checkDetails(item);
      }
  };

  // Helper untuk parsing log detail ONU
  const parseOnuDetails = (raw, existingName = "-") => {
      let rxPower = "N/A", wanInfo = "N/A", vlan = "N/A", name = existingName;
      
      const rxMatch1 = raw.match(/down.*?Rx:\s*(-?[\d.]+)/i);
      const rxMatch2 = raw.match(/Rx optical power.*?:\s*(-?[\d.]+)/i);
      if (rxMatch1) rxPower = rxMatch1[1] + " dBm"; 
      else if (rxMatch2) rxPower = rxMatch2[1] + " dBm";
      
      if (raw.includes("wan-ip") || raw.includes("WAN")) wanInfo = "Configured";
      const ipMatch = raw.match(/IP Address\s*:\s*([\d.]+)/i) || raw.match(/Address\s*:\s*([\d.]+)/i);
      if (ipMatch) wanInfo = ipMatch[1];

      const vlanMatch = raw.match(/vlan\s+(\d+)/i) || 
                        raw.match(/user-vlan\s+(\d+)/i) || 
                        raw.match(/CVLAN\s+Priority[\s\S]+?(\d+)/i) ||
                        raw.match(/UserVlan\s+Vlan[\s\S]+?(\d+)\s+(\d+)/i);
      
      if (vlanMatch) vlan = vlanMatch[1] !== '0' ? vlanMatch[1] : (vlanMatch[2] || 'N/A');
      
      const structuredData = parseOltLogs(raw);
      // Cari semua kemungkinan yang bisa jadi nama dengan PRIORITAS (V2)
      const getBestName = () => {
          // 1. Prioritas Utama: Key yang persis 'NAME' atau 'ONU NAME'
          const primary = structuredData.find(item => {
              const k = item.key.trim().toUpperCase();
              const v = item.value.trim().toLowerCase();
              return (k === 'NAME' || k === 'ONU NAME') && !v.includes('password') && !v.startsWith('omci_') && v.length > 1;
          });
          if (primary) return primary.value.trim();

          // 2. Prioritas Kedua: DESCRIPTION
          const secondary = structuredData.find(item => {
              const k = item.key.trim().toUpperCase();
              const v = item.value.trim().toLowerCase();
              return (k === 'DESCRIPTION' || k === 'DESC') && !v.includes('password') && !v.startsWith('omci_') && v.length > 1;
          });
          if (secondary) return secondary.value.trim();

          return null;
      };

      const foundName = getBestName();

      if (foundName) {
          name = foundName;
      } else if (name && (name.toLowerCase().includes('password') || name.toLowerCase().startsWith('omci_'))) {
          name = "-";
      }

      // Final Clean up: buang karakter aneh
      if (name) name = name.replace(/['"]/g, '').trim();

      return { rxPower, wanInfo, vlan, name };
  };

  const checkDetails = async (item) => {
      setProcessingId(item.uniqueId);
      const backendUrl = apiConfig.url.replace(/\/$/, "");
      const interfaceName = `gpon-onu_${item.rack}/${item.shelf}/${item.slot}:${item.index}`;
      try {
          const res = await fetch(`${backendUrl}/onu/details`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...oltCreds, interfaceName, rack: item.rack, shelf: item.shelf, slot: item.slot, port: item.port, onuIndex: item.index }) });
          const json = await res.json();
          
          if (json.success && json.raw && json.raw.length > 20) {
              const { rxPower, wanInfo, vlan, name } = parseOnuDetails(json.raw, item.name);
              const updatedItem = { ...item, rxPower, wanInfo, vlan, name, rawDetail: json.raw };
              const newData = data.map(d => d.uniqueId === item.uniqueId ? updatedItem : d);
              setData(newData);
              saveToDatabase(newData);
              
              // Selalu update selectedDetails jika modal sedang terbuka untuk item ini
              setSelectedDetails(prev => (prev && prev.uniqueId === item.uniqueId) ? updatedItem : prev);
              
              if (!showDetailsModal) {
                  setSelectedDetails(updatedItem);
                  setShowDetailsModal(true);
                  setViewMode('table');
              }
          }
      } catch (e) { console.error(e); } finally { setProcessingId(null); }
  };

  const handleBulkCheckDetails = async () => {
      let targetOnus = filteredData.filter(item => !item.name || item.name === '-' || !item.rxPower || item.rxPower === 'N/A');
      if (targetOnus.length === 0) {
          if(confirm(`Semua ONU di tampilan ini sudah memiliki detail. Paksa scan ulang SEMUA detail ONU yang tampil?`)) {
              targetOnus = filteredData;
          } else { return; }
      } else {
          if (!confirm(`Terdapat ${targetOnus.length} ONU yang belum memiliki detail data. Lanjutkan pengecekan otomatis?`)) return;
      }
      setLoading(true);
      const backendUrl = apiConfig.url.replace(/\/$/, "");
      let currentData = [...data]; 
      for (let i = 0; i < targetOnus.length; i++) {
          const item = targetOnus[i];
          setProcessingId(item.uniqueId); 
          const interfaceName = `gpon-onu_${item.rack}/${item.shelf}/${item.slot}:${item.index}`;
          try {
              const res = await fetch(`${backendUrl}/onu/details`, {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ ...oltCreds, interfaceName, rack: item.rack, shelf: item.shelf, slot: item.slot, port: item.port, onuIndex: item.index })
              });
              const json = await res.json();
              if (json.success && json.raw && json.raw.length > 50) {
                  const { rxPower, wanInfo, vlan, name } = parseOnuDetails(json.raw, item.name);
                  const updatedItem = { ...item, rxPower, wanInfo, vlan, name, rawDetail: json.raw };
                  currentData = currentData.map(d => d.uniqueId === item.uniqueId ? updatedItem : d);
                  setData(currentData);
                  // Simpan ke database per item agar aman jika di-refresh
                  saveToDatabase(currentData);
              }
          } catch (e) { console.error(`Gagal cek detail massal untuk ONU ${item.uniqueId}:`, e); }
          await new Promise(resolve => setTimeout(resolve, 3500));
      }
      setProcessingId(null); setLoading(false);
      alert(`Pengecekan detail massal selesai!`);
  };

  const syncToBilling = async () => {
    if (!confirm(`Sinkronkan ${filteredData.length} data ONU ke Billing System?`)) return;
    setSyncLoading(true);
    const backendUrl = apiConfig.url.replace(/\/$/, "");
    try {
        let successCount = 0;
        for (const item of filteredData) {
            try {
                const res = await fetch(`${backendUrl}/provision`, { 
                    method: 'POST', 
                    headers: { 'Content-Type': 'application/json' }, 
                    body: JSON.stringify({ 
                        onlySyncBilling: true,
                        sn: item.sn,
                        name: item.name,
                        onuIndex: item.index,
                        rack: item.rack,
                        shelf: item.shelf,
                        slot: item.slot,
                        customer_id: item.customer_id
                    })
                });
                const json = await res.json();
                if (json.success) successCount++;
            } catch (err) { console.error("Sync error for SN", item.sn, err); }
        }
        alert(`Berhasil sinkronisasi ${successCount} dari ${filteredData.length} ONU ke Billing.`);
    } catch (e) { alert("Error: " + e.message); }
    finally { setSyncLoading(false); }
  };

  const handleOpenEditWan = (onu) => {
      setEditingOnu(onu);
      setEditData({
          name: onu.name || '',
          wa_number: onu.wa_number || '', 
          pppoe_user: onu.pppoe_user || '',
          pppoe_pass: '', 
          vlan: onu.vlan || '',
          wifi_ssid: onu.wifi_ssid || '', 
          wifi_password: onu.wifi_password || ''
      });
      setShowEditWan(true);
  };

  const handleUpdateWan = async () => {
      if (!editData.name || !editData.pppoe_user || !editData.vlan) {
          return alert("Harap isi Nama, Username, dan VLAN!");
      }
      setEditLoading(true);
      const backendUrl = apiConfig.url.replace(/\/$/, "");
      try {
          const res = await fetch(`${backendUrl}/onu/edit-wan`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                  ...oltCreds,
                  uniqueId: editingOnu.uniqueId,
                  rack: editingOnu.rack,
                  shelf: editingOnu.shelf,
                  slot: editingOnu.slot,
                  onuIndex: editingOnu.onuIndex || editingOnu.index,
                  ...editData
              })
          });
          const json = await res.json();
          if (json.success) {
              alert("✅ Data Pelanggan Berhasil diperbarui!");
              setShowEditWan(false);
              setData(prev => prev.map(d => d.uniqueId === editingOnu.uniqueId ? { 
                  ...d, 
                  name: editData.name, 
                  wa_number: editData.wa_number,
                  pppoe_user: editData.pppoe_user, 
                  vlan: editData.vlan 
              } : d));
          } else {
              alert("❌ Gagal: " + (json.error || "Terjadi kesalahan"));
          }
      } catch (e) { alert("Error: " + e.message); }
      finally { setEditLoading(false); }
  };

  const handleSaveWifi = async () => {
      if (!editData.wifi_ssid && !editData.wifi_password) {
          return alert("Harap isi SSID atau Password WiFi!");
      }
      setEditLoading(true);
      const backendUrl = apiConfig.url.replace(/\/$/, "");
      try {
          const res = await fetch(`${backendUrl}/onu/edit-wifi`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                  ...oltCreds,
                  uniqueId: editingOnu.uniqueId,
                  rack: editingOnu.rack,
                  shelf: editingOnu.shelf,
                  slot: editingOnu.slot,
                  onuIndex: editingOnu.index,
                  wifi_ssid: editData.wifi_ssid,
                  wifi_password: editData.wifi_password
              })
          });
          const json = await res.json();
          if (json.success) {
              alert("✅ WiFi berhasil diperbarui!");
              setShowEditWan(false);
              // Update state agar 'diingat' di UI tanpa refresh
              setData(prev => prev.map(d => d.uniqueId === editingOnu.uniqueId ? {
                  ...d,
                  wifi_ssid: editData.wifi_ssid,
                  wifi_password: editData.wifi_password
              } : d));
          } else { alert("❌ Gagal Simpan WiFi: " + json.error); }
      } catch (e) { alert("Error: " + e.message); } finally { setEditLoading(false); }
  };

  const fetchUncfg = async () => {
    setLoading(true); setError(''); setData([]);
    const backendUrl = apiConfig.url.replace(/\/$/, "");
    try {
      const res = await fetch(`${backendUrl}/query`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...oltCreds, command: 'show gpon onu uncfg' }) });
      const json = await res.json();
      if (json.success) {
        const lines = json.output.split('\n');
        const parsed = [];
        const regex = /(?:gpon-onu_)?(\d+)\/(\d+)\/(\d+):(\d+)\s+([A-Z0-9]+)/i;
        lines.forEach(line => {
              const match = line.match(regex);
              if (match) {
                  const uniqueId = `${match[1]}-${match[2]}-${match[3]}-${match[4]}`;
                  parsed.push({ uniqueId, id: `${match[1]}/${match[2]}/${match[3]}:${match[4]}`, rack: match[1], shelf: match[2], slot: match[3], port: match[4], index: match[4], onuIndex: match[4], sn: match[5] });
              }
        });
        setData(parsed);
        if(parsed.length === 0) setError("Tidak ditemukan ONU Unregistered.");
      } else setError(json.error);
    } catch (err) { setError(err.message); } finally { setLoading(false); }
  };

  const fetchRegistered = async () => {
     setLoading(true); setError('');
     const backendUrl = apiConfig.url.replace(/\/$/, "");
     const runScan = async (cmd) => { try { const res = await fetch(`${backendUrl}/query`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...oltCreds, command: cmd }) }); return await res.json(); } catch(e) { return { success: false }; } };
     try {
       const dbRes = await fetch(`${backendUrl}/onus`);
       const dbOnus = await dbRes.json();
       let json = await runScan('show gpon onu state');
       if (!json.success || !json.output || json.output.length < 50) json = await runScan('show onu');
       if(json.success && json.output) {
         const lines = json.output.split('\n');
         const parsed = [];
         const regex = /(?:gpon-onu_)?(\d+)\/(\d+)\/(\d+):(\d+)\s+(\w+)\s+(\w+)\s+(\w+)/;
         lines.forEach(line => {
             if(line.includes("OnuIndex") || line.includes("----")) return;
             const match = line.match(regex);
             if(match) {
                 const uniqueId = `${match[1]}-${match[2]}-${match[3]}-${match[4]}`;
                 const existingItem = Array.isArray(dbOnus) ? dbOnus.find(d => d.uniqueId === uniqueId) : null;
                 parsed.push({ 
                     uniqueId: uniqueId, rack: match[1], shelf: match[2], slot: match[3], port: match[4], index: match[4], onuIndex: match[4],
                     adminState: match[5], omccState: match[6], phaseState: match[7], 
                     sn: existingItem?.sn || '', 
                     name: existingItem?.name || '', 
                     rxPower: existingItem?.rxPower || '', 
                     vlan: existingItem?.vlan || '',
                     wa_number: existingItem?.wa_number || '',
                     pppoe_user: existingItem?.pppoe_user || ''
                 });
             }
         });
         if(parsed.length > 0) { setData(parsed); saveToDatabase(parsed); } else { setError("Tidak ada data ONU ditemukan."); }
       } else setError(json.error || "Gagal mengambil data.");
     } catch(e){ setError(e.message); } finally { setLoading(false); }
  };

  const filteredData = data.filter(item => {
      const itemPon = `${item.rack}/${item.shelf}/${item.slot}`;
      if (selectedPon !== 'ALL' && itemPon !== selectedPon) return false;
      if (!searchTerm) return true;
      const lower = searchTerm.toLowerCase();
      if (item.sn && item.sn.toLowerCase().includes(lower)) return true;
      if (item.name && item.name.toLowerCase().includes(lower)) return true; 
      if (item.wa_number && item.wa_number.toLowerCase().includes(lower)) return true;
      if (item.pppoe_user && item.pppoe_user.toLowerCase().includes(lower)) return true;
      const loc = `${item.rack}/${item.shelf}/${item.slot}:${item.index}`;
      return loc.includes(lower);
  });

  return (
    <div className="space-y-6 animate-fadeIn">
      {/* Header & Control */}
      <div className="bg-white p-4 md:p-6 rounded-2xl shadow-sm border border-slate-100 flex flex-col justify-between gap-4">
        <div className="flex flex-col lg:flex-row justify-between items-stretch lg:items-center w-full gap-4">
            <div className="flex bg-slate-100 p-1 rounded-xl w-full lg:w-auto">
                <button onClick={() => {setActiveTab('uncfg'); setData([]); setSearchTerm('')}} className={`flex-1 lg:flex-none px-4 py-2 rounded-lg text-xs md:text-sm font-bold transition-all ${activeTab === 'uncfg' ? 'bg-white text-blue-600 shadow' : 'text-slate-500 hover:text-slate-700'}`}>New ONU</button>
                <button onClick={() => {setActiveTab('registered'); setSearchTerm('')}} className={`flex-1 lg:flex-none px-4 py-2 rounded-lg text-xs md:text-sm font-bold transition-all ${activeTab === 'registered' ? 'bg-white text-green-600 shadow' : 'text-slate-500 hover:text-slate-700'}`}>Registered List</button>
            </div>
            
            {activeTab === 'uncfg' && (
                <button onClick={fetchUncfg} disabled={loading} className="bg-blue-600 text-white px-5 py-3 rounded-xl font-bold shadow-lg shadow-blue-500/20 hover:bg-blue-700 transition flex items-center justify-center disabled:opacity-50 w-full lg:w-auto">
                    <RefreshCw className={`w-4 h-4 mr-2 ${loading ? 'animate-spin' : ''}`} /> 
                    <span className="lg:hidden">SCAN ONU BARU</span>
                    <span className="hidden lg:inline">Scan Unconfigured</span>
                </button>
            )}
            
            {activeTab === 'registered' && (
               <div className="flex flex-wrap items-center gap-2 md:gap-3 w-full lg:w-auto justify-start lg:justify-end">
                  {uniquePons.length > 0 && (
                      <div className="relative">
                          <div className="absolute inset-y-0 left-0 flex items-center pl-3 pointer-events-none">
                              <Filter className="w-4 h-4 text-indigo-500" />
                          </div>
                          <select 
                              value={selectedPon} 
                              onChange={(e) => setSelectedPon(e.target.value)}
                              className="pl-9 pr-8 py-2 border border-indigo-200 bg-indigo-50 text-indigo-800 rounded-xl text-sm font-bold outline-none focus:ring-2 focus:ring-indigo-500 cursor-pointer appearance-none"
                          >
                              <option value="ALL">Semua PON</option>
                              {uniquePons.map(pon => (
                                  <option key={pon} value={pon}>Port PON {pon}</option>
                              ))}
                          </select>
                      </div>
                  )}

                  <div className="relative flex-1 min-w-[140px] lg:flex-none">
                      <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400"/>
                      <input type="text" placeholder="Cari..." value={searchTerm} onChange={(e) => setSearchTerm(e.target.value)} className="pl-9 pr-4 py-2 border rounded-xl text-sm outline-none focus:ring-2 focus:ring-green-500 w-full lg:w-48"/>
                  </div>
                  
                  <button onClick={handlePrint} className="bg-slate-800 text-white px-3 py-2.5 rounded-xl font-bold hover:bg-slate-700 transition flex items-center shadow-lg" title="Cetak Laporan">
                     <Printer className="w-4 h-4"/>
                  </button>
                  
                  <div className="flex gap-2 w-full lg:w-auto">
                    <button onClick={handleBulkCheckDetails} disabled={loading} className="flex-1 lg:flex-none bg-indigo-600 text-white px-3 py-2.5 rounded-xl font-bold hover:bg-indigo-700 transition flex items-center justify-center disabled:opacity-50 shadow-lg shadow-indigo-500/20 text-xs">
                        <Database className={`w-3.5 h-3.5 mr-1.5 ${loading && activeTab === 'registered' && processingId ? 'animate-pulse' : ''}`} /> Auto Cek
                    </button>

                    <button onClick={syncToBilling} disabled={syncLoading || filteredData.length === 0} className="flex-1 lg:flex-none bg-blue-600 text-white px-3 py-2.5 rounded-xl font-bold hover:bg-blue-700 transition flex items-center justify-center disabled:opacity-50 shadow-lg shadow-blue-500/20 text-xs">
                        {syncLoading ? <RefreshCw className="w-3.5 h-3.5 animate-spin mr-1.5"/> : <Globe className="w-3.5 h-3.5 mr-1.5"/>} Sync
                    </button>

                    <button onClick={fetchRegistered} disabled={loading} className="flex-1 lg:flex-none bg-green-600 text-white px-3 py-2.5 rounded-xl font-bold hover:bg-green-700 transition flex items-center justify-center disabled:opacity-50 shadow-lg shadow-green-500/20 text-xs">
                        <RefreshCw className={`w-3.5 h-3.5 mr-1.5 ${loading && !processingId ? 'animate-spin' : ''}`} /> Scan
                    </button>
                  </div>
               </div>
            )}
        </div>

        {activeTab === 'uncfg' && selectedItems.length > 0 && (
            <div className="w-full bg-blue-50 border border-blue-100 p-3 rounded-xl flex items-center justify-between animate-fadeIn">
                <div className="flex items-center text-blue-800 font-bold text-sm">
                    <CheckSquare className="w-4 h-4 mr-2"/> {selectedItems.length} ONU Dipilih
                </div>
                <button onClick={() => onBulkProvisionRequest(selectedItems)} className="bg-blue-600 hover:bg-blue-700 text-white px-3 py-1.5 rounded-lg text-xs font-bold shadow flex items-center">
                    <Zap className="w-3 h-3 mr-1" /> REGISTER MASSAL
                </button>
            </div>
        )}
      </div>

      {/* Tabel Data */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-100 min-h-[300px] overflow-x-auto w-full">
        <table className="w-full text-left text-sm min-w-[800px]">
          <thead className="bg-slate-50 border-b border-slate-100 text-slate-500 uppercase text-xs tracking-wider">
            <tr>
              {activeTab === 'uncfg' && <th className="px-6 py-4 w-10"><input type="checkbox" onChange={toggleSelectAll} checked={data.length > 0 && selectedItems.length === data.length} className="rounded cursor-pointer w-4 h-4"/></th>}
              {activeTab === 'uncfg' ? (
                <> <th className="px-6 py-4">Serial Number</th> <th className="px-6 py-4">Location</th> <th className="px-6 py-4 text-right">Action</th> </>
              ) : (
                <> 
                   <th className="px-6 py-4">Interface</th> 
                   <th className="px-6 py-4">Pelanggan / Kontak</th> 
                   <th className="px-6 py-4">State</th> 
                   <th className="px-6 py-4">Redaman</th> 
                   <th className="px-6 py-4 text-right">Actions</th> 
                </>
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-50">
             {data.length === 0 && !loading && <tr><td colSpan="6" className="px-6 py-12 text-center text-slate-400 italic">{error ? error : "Data kosong."}</td></tr>}
             {loading && !processingId && <tr><td colSpan="6" className="px-6 py-12 text-center"><div className="flex flex-col items-center text-blue-500"><RefreshCw className="w-8 h-8 animate-spin mb-2"/>Retrieving...</div></td></tr>}
             {filteredData.map((item, i) => (
                <tr key={i} className={`hover:bg-blue-50/50 transition-colors group ${processingId === item.uniqueId ? 'bg-indigo-50/50' : ''}`}>
                  {activeTab === 'uncfg' ? (
                    <>
                      <td className="px-6 py-4"><input type="checkbox" checked={!!selectedItems.find(s => s.uniqueId === item.uniqueId)} onChange={() => toggleSelect(item)} className="cursor-pointer w-4 h-4"/></td>
                      <td className="px-6 py-4 font-mono font-bold text-slate-700">{item.sn}</td>
                      <td className="px-6 py-4 text-slate-600">Port {item.rack}/{item.shelf}/{item.slot}</td>
                      <td className="px-6 py-4 text-right"><button onClick={() => onProvisionRequest(item)} className="bg-white border border-blue-200 text-blue-600 hover:bg-blue-600 hover:text-white px-3 py-1.5 rounded text-xs font-bold shadow-sm">Provision</button></td>
                    </>
                  ) : (
                    <>
                      <td className="px-6 py-4 font-bold font-mono text-slate-700">{item.rack}/{item.shelf}/{item.slot}:{item.index}</td>
                      <td className="px-6 py-4">
                          <div className="font-bold text-slate-700">
                            {processingId === item.uniqueId ? (
                              <span className="text-indigo-500 animate-pulse text-xs">Mengecek...</span>
                            ) : (
                              (item.name && item.name.toLowerCase().includes('password') ? "-" : (item.name || "-"))
                            )}
                          </div>
                         <div className="flex flex-wrap gap-x-3 gap-y-0.5 mt-0.5">
                            {item.wa_number && <div className="text-[10px] text-green-600 font-medium flex items-center"><Phone className="w-2.5 h-2.5 mr-1"/>{item.wa_number}</div>}
                            {item.pppoe_user && <div className="text-[10px] text-indigo-600 font-mono flex items-center"><User className="w-2.5 h-2.5 mr-1"/>{item.pppoe_user}</div>}
                            {item.wanInfo && item.wanInfo !== 'N/A' && item.wanInfo !== 'Configured' && (
                               <div className="text-[10px] text-orange-600 font-bold flex items-center bg-orange-50 px-1 rounded shadow-sm border border-orange-100">
                                   <Globe className="w-2.5 h-2.5 mr-1"/> {item.wanInfo}
                               </div>
                            )}
                         </div>
                      </td>
                      <td className="px-6 py-4"><span className={`px-2 py-1 rounded text-xs font-bold ${item.phaseState === 'working' ? 'bg-green-100 text-green-700' : (item.phaseState === 'offline' || item.phaseState === 'los' || item.phaseState === 'dying_gasp' ? 'bg-red-100 text-red-700' : 'bg-orange-100 text-orange-700')}`}>{item.phaseState}</span></td>
                      
                      <td className="px-6 py-4 font-mono text-xs">
                          {item.rxPower && item.rxPower !== "N/A" ? 
                              <button 
                                onClick={() => handleOpenDetails(item)} 
                                disabled={processingId === item.uniqueId}
                                className="text-green-600 font-bold hover:bg-green-50 px-2 py-1 rounded transition-colors flex items-center gap-1"
                              >
                                  {item.rxPower}
                                  {processingId === item.uniqueId && <RefreshCw className="w-2.5 h-2.5 animate-spin"/>}
                              </button> 
                              : 
                              <button onClick={() => handleOpenDetails(item)} disabled={processingId === item.uniqueId || loading} className="text-blue-500 text-[10px] bg-blue-50 px-2 py-1 rounded font-bold hover:bg-blue-100 transition-colors">
                                  {processingId === item.uniqueId ? <RefreshCw className="w-3 h-3 animate-spin"/> : "CEK DETAILS"}
                              </button>
                          }
                      </td>
                      
                      <td className="px-6 py-4 text-right flex justify-end gap-1">
                          <button onClick={() => handleOpenDetails(item)} className="text-indigo-500 hover:bg-indigo-50 p-2 rounded-full" title="Detail Konfigurasi / Log">
                              <Terminal className="w-4 h-4"/>
                          </button>
                          <button onClick={() => handleOpenEditWan(item)} className="text-blue-500 hover:bg-blue-50 p-2 rounded-full" title="Edit Data Pelanggan">
                              <Globe className="w-4 h-4"/>
                          </button>
                          <button onClick={() => handleDelete(item)} disabled={processingId === item.uniqueId || loading} className="text-red-500 hover:bg-red-50 p-2 rounded-full" title="Hapus ONU">
                              <Trash2 className="w-4 h-4"/>
                          </button>
                      </td>
                    </>
                  )}
                </tr>
             ))}
          </tbody>
        </table>
      </div>

      {/* MODAL EDIT DATA PELANGGAN */}
      {showEditWan && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 backdrop-blur-sm animate-fadeIn p-2 md:p-4">
              <div className="bg-white rounded-[2rem] shadow-2xl w-[95%] max-w-lg max-h-[90vh] flex flex-col overflow-hidden border border-slate-200">
                  <div className="p-4 md:p-6 border-b border-slate-100 flex items-center justify-between bg-blue-50">
                      <div className="flex items-center">
                          <div className="bg-blue-600 p-2 rounded-xl mr-3 shadow-lg shadow-blue-500/30">
                              <Globe className="w-5 h-5 text-white" />
                          </div>
                          <div className="min-w-0">
                              <h3 className="font-bold text-slate-800 text-sm md:text-base truncate">Edit Data Pelanggan</h3>
                              <p className="text-[9px] md:text-[10px] font-bold text-blue-600 uppercase tracking-widest truncate">{editingOnu?.sn}</p>
                          </div>
                      </div>
                      <button onClick={() => setShowEditWan(false)} className="text-slate-400 hover:text-slate-600 p-2">
                          <X className="w-6 h-6" />
                      </button>
                  </div>
                  <div className="p-4 md:p-8 space-y-4 md:space-y-5 overflow-y-auto custom-scrollbar flex-1">
                      <div className="space-y-1.5">
                          <label className="text-[10px] font-bold text-slate-500 uppercase tracking-wider ml-1">Nama Customer</label>
                          <div className="relative group">
                              <User className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 group-focus-within:text-blue-500 transition-colors" />
                              <input 
                                  type="text" 
                                  value={editData.name} 
                                  onChange={(e) => setEditData({...editData, name: e.target.value})}
                                  placeholder="Nama Lengkap"
                                  className="w-full pl-11 pr-4 py-3.5 bg-slate-50 border border-slate-200 rounded-2xl focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-500 transition-all font-medium text-slate-700"
                              />
                          </div>
                      </div>

                      <div className="space-y-1.5">
                          <label className="text-[10px] font-bold text-slate-500 uppercase tracking-wider ml-1">Deskripsi / Kontak</label>
                          <div className="relative group">
                              <Edit className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 group-focus-within:text-blue-500 transition-colors" />
                              <input 
                                  type="text" 
                                  value={editData.wa_number} 
                                  onChange={(e) => setEditData({...editData, wa_number: e.target.value})}
                                  placeholder="Nomor WA atau Keterangan"
                                  className="w-full pl-11 pr-4 py-3.5 bg-slate-50 border border-slate-200 rounded-2xl focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-500 transition-all font-medium text-slate-700"
                              />
                          </div>
                      </div>

                      <div className="grid grid-cols-2 gap-4">
                          <div className="space-y-1.5">
                              <label className="text-[10px] font-bold text-slate-500 uppercase tracking-wider ml-1">Username PPPoE</label>
                              <div className="relative group">
                                  <User className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                                  <input 
                                      type="text" 
                                      value={editData.pppoe_user} 
                                      onChange={(e) => setEditData({...editData, pppoe_user: e.target.value})}
                                      className="w-full pl-11 pr-4 py-3.5 bg-slate-50 border border-slate-200 rounded-2xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 font-medium"
                                  />
                              </div>
                          </div>
                          <div className="space-y-1.5">
                              <label className="text-[10px] font-bold text-slate-500 uppercase tracking-wider ml-1">Password</label>
                              <div className="relative group">
                                  <Database className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                                  <input 
                                      type="text" 
                                      value={editData.pppoe_pass} 
                                      onChange={(e) => setEditData({...editData, pppoe_pass: e.target.value})}
                                      className="w-full pl-11 pr-4 py-3.5 bg-slate-50 border border-slate-200 rounded-2xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 font-medium"
                                  />
                              </div>
                          </div>
                      </div>

                      <div className="space-y-1.5">
                          <label className="text-[10px] font-bold text-slate-500 uppercase tracking-wider ml-1">VLAN ID</label>
                          <div className="relative group">
                              <Database className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                              <input 
                                  type="number" 
                                  value={editData.vlan} 
                                  onChange={(e) => setEditData({...editData, vlan: e.target.value})}
                                  className="w-full pl-11 pr-4 py-3.5 bg-slate-50 border border-slate-200 rounded-2xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 font-medium"
                              />
                          </div>
                      </div>

                       <div className="bg-gradient-to-br from-indigo-50 to-blue-50 p-6 rounded-2xl border border-indigo-100 mb-6">
                           <h3 className="text-sm font-black text-indigo-700 uppercase tracking-widest mb-4 flex items-center">
                               <RefreshCw className="w-4 h-4 mr-2" /> Pengaturan WiFi (SSID)
                           </h3>
                           <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                               <div>
                                   <label className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1.5 ml-1">Nama WiFi (SSID)</label>
                                   <input 
                                       value={editData.wifi_ssid} 
                                       onChange={e => setEditData({...editData, wifi_ssid: e.target.value})} 
                                       className="w-full p-4 bg-white border border-slate-200 rounded-2xl focus:ring-4 focus:ring-indigo-100 outline-none transition-all font-bold text-slate-700 placeholder:text-slate-300"
                                       placeholder="Cth: MyHotspot"
                                   />
                               </div>
                               <div>
                                   <label className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1.5 ml-1">Password WiFi</label>
                                   <input 
                                       value={editData.wifi_password} 
                                       onChange={e => setEditData({...editData, wifi_password: e.target.value})} 
                                       className="w-full p-4 bg-white border border-slate-200 rounded-2xl focus:ring-4 focus:ring-indigo-100 outline-none transition-all font-bold text-slate-700 placeholder:text-slate-300"
                                       placeholder="Minimal 8 karakter"
                                   />
                               </div>
                           </div>
                           <p className="text-[10px] text-slate-400 mt-3 font-medium flex items-center gap-1.5 ml-1">
                               <AlertTriangle className="w-3 h-3 text-amber-500" /> Perubahan WiFi akan langsung dikirim ke modem via OLT Telnet.
                           </p>
                           <button 
                             onClick={handleSaveWifi}
                             disabled={editLoading}
                             className="mt-4 w-full bg-indigo-600 hover:bg-indigo-700 text-white p-4 rounded-2xl font-black text-xs uppercase tracking-[0.2em] transition-all shadow-lg shadow-indigo-200 flex items-center justify-center gap-2 group disabled:opacity-50"
                           >
                              {editLoading ? <RefreshCw className="w-4 h-4 animate-spin" /> : 'UPDATE WIFI SAJA'}
                           </button>
                       </div>

                      <div className="flex flex-col md:flex-row gap-3 pt-4 border-t border-slate-100 p-4 md:p-8 bg-slate-50 flex-shrink-0">
                          <button 
                              onClick={() => setShowEditWan(false)}
                              className="order-2 md:order-1 flex-1 px-6 py-3.5 border border-slate-200 text-slate-500 font-bold rounded-2xl hover:bg-slate-50 transition-all"
                          >
                              Batal
                          </button>
                          <button 
                              onClick={handleUpdateWan}
                              disabled={editLoading}
                              className="order-1 md:order-2 flex-[2] bg-blue-600 hover:bg-blue-700 text-white px-6 py-3.5 rounded-2xl font-bold shadow-xl shadow-blue-500/20 transition-all flex items-center justify-center disabled:opacity-50"
                          >
                              {editLoading ? <RefreshCw className="w-5 h-5 animate-spin mr-2" /> : "Simpan Perubahan"}
                          </button>
                      </div>
                  </div>
              </div>
          </div>
      )}

      {/* MODAL DETAIL KONFIGURASI ONU - PREMIUM REDESIGN */}
       {showDetailsModal && selectedDetails && (
           <div className="fixed inset-0 z-[110] flex items-center justify-center bg-slate-900/80 backdrop-blur-xl animate-fadeIn p-2 md:p-4 overflow-y-auto">
               <div className="bg-white/90 backdrop-blur-md rounded-3xl md:rounded-[2.5rem] shadow-2xl w-full max-w-4xl overflow-hidden border border-white/50 animate-slideUp">
                   {/* Header */}
                   <div className="p-5 md:p-8 border-b border-slate-100 flex flex-col lg:flex-row lg:items-center justify-between gap-6 bg-gradient-to-br from-slate-50/50 to-white/50">
                       <div className="flex items-center">
                           <div className="bg-gradient-to-br from-indigo-600 to-violet-700 p-2 md:p-3 rounded-2xl mr-4 md:mr-5 shadow-xl shadow-indigo-500/40 transform hover:scale-110 transition-transform duration-300">
                               <Terminal className="w-6 h-6 md:w-7 md:h-7 text-white" />
                           </div>
                           <div className="min-w-0">
                               <h3 className="font-black text-slate-800 text-lg md:text-xl tracking-tight truncate">Detail Konfigurasi [V2]</h3>
                               <div className="flex flex-wrap items-center gap-2 mt-1">
                                   <span className="text-[10px] md:text-xs font-black bg-indigo-100 text-indigo-700 px-2 py-0.5 rounded-md uppercase tracking-widest">{selectedDetails.sn}</span>
                                   <span className="text-slate-300 hidden md:inline">/</span>
                                   <span className="text-[10px] md:text-xs font-bold text-slate-500">{selectedDetails.rack}/{selectedDetails.shelf}/{selectedDetails.slot}:{selectedDetails.index}</span>
                               </div>
                           </div>
                       </div>
                       <div className="flex flex-wrap items-center gap-3 md:gap-4 justify-between lg:justify-end">
                           {processingId === selectedDetails.uniqueId ? (
                                 <div className="flex items-center gap-2 text-indigo-600 font-bold text-[10px] md:text-xs animate-pulse">
                                     <RefreshCw className="w-4 h-4 animate-spin"/> SCANNING...
                                 </div>
                           ) : (
                               <button 
                                 onClick={() => checkDetails(selectedDetails)}
                                 className="bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-2 md:px-4 md:py-2.5 rounded-xl transition-all flex items-center gap-2 font-black text-[10px] md:text-xs shadow-lg shadow-indigo-500/20 active:scale-95"
                               >
                                  <RefreshCw className="w-3.5 h-3.5 md:w-4 md:h-4" /> 
                                  <span className="hidden sm:inline">REFRESH</span>
                               </button>
                           )}
                           
                           <div className="flex bg-slate-100 p-1 rounded-xl border border-slate-200 shadow-inner">
                               <button 
                                  onClick={() => setViewMode('table')}
                                  className={`px-3 py-1.5 md:px-4 md:py-2 rounded-lg text-[9px] md:text-[10px] font-black tracking-widest transition-all ${viewMode === 'table' ? 'bg-white text-indigo-600 shadow-md' : 'text-slate-500'}`}
                               >
                                  TABLE
                               </button>
                               <button 
                                  onClick={() => setViewMode('raw')}
                                  className={`px-3 py-1.5 md:px-4 md:py-2 rounded-lg text-[9px] md:text-[10px] font-black tracking-widest transition-all ${viewMode === 'raw' ? 'bg-white text-indigo-600 shadow-md' : 'text-slate-500'}`}
                               >
                                  RAW
                               </button>
                           </div>
                           
                           <button 
                             onClick={() => {
                                 navigator.clipboard.writeText(selectedDetails.rawDetail);
                                 alert("Berhasil disalin!");
                             }}
                             className="bg-white hover:bg-slate-50 text-slate-700 px-3 py-2 md:px-4 md:py-2.5 rounded-xl border border-slate-200 transition-all flex items-center gap-2 font-black text-[10px] md:text-xs shadow-sm"
                           >
                              <Copy className="w-3.5 h-3.5 md:w-4 md:h-4 text-indigo-600" />
                              <span className="hidden sm:inline">COPY</span>
                           </button>

                           <button onClick={() => setShowDetailsModal(false)} className="bg-red-50 text-red-500 p-2 rounded-xl border border-red-100 hover:bg-red-100 transition-all">
                               <X className="w-5 h-5 md:w-6 md:h-6" />
                           </button>
                       </div>
                   </div>

                   {/* Content Body */}
                   <div className="p-4 md:p-10 max-h-[75vh] overflow-y-auto custom-scrollbar">
                      {/* Summary Grid */}
                      <div className="grid grid-cols-1 md:grid-cols-4 gap-6 mb-10">
                          <div className="bg-gradient-to-br from-emerald-400/10 to-teal-500/10 border border-emerald-200/50 p-6 rounded-3xl relative overflow-hidden group">
                              <div className="absolute top-0 right-0 p-3 opacity-10 group-hover:opacity-20 transition-opacity">
                                  <Power className="w-12 h-12 text-emerald-600" />
                              </div>
                              <div className="flex items-center gap-2 text-emerald-600 mb-2">
                                  <Power className="w-4 h-4 font-black" />
                                  <span className="text-[10px] font-black uppercase tracking-[0.15em]">RX Power</span>
                              </div>
                              <div className="text-3xl font-black text-emerald-800 drop-shadow-sm">{selectedDetails.rxPower || 'N/A'}</div>
                              <div className="text-[10px] font-bold text-emerald-600/60 mt-1">Optical Attenuation</div>
                          </div>

                          <div className="bg-gradient-to-br from-blue-400/10 to-indigo-500/10 border border-blue-200/50 p-6 rounded-3xl relative overflow-hidden group">
                              <div className="absolute top-0 right-0 p-3 opacity-10 group-hover:opacity-20 transition-opacity">
                                  <Activity className="w-12 h-12 text-blue-600" />
                              </div>
                              <div className="flex items-center gap-2 text-blue-600 mb-2">
                                  <Activity className="w-4 h-4" />
                                  <span className="text-[10px] font-black uppercase tracking-[0.15em]">Phase State</span>
                              </div>
                              <div className="text-3xl font-black text-blue-800 drop-shadow-sm capitalize">{selectedDetails.phaseState || 'N/A'}</div>
                              <div className="text-[10px] font-bold text-blue-600/60 mt-1">Current Connection Status</div>
                          </div>

                          <div className="bg-gradient-to-br from-amber-400/10 to-orange-500/10 border border-amber-200/50 p-6 rounded-3xl relative overflow-hidden group">
                              <div className="absolute top-0 right-0 p-3 opacity-10 group-hover:opacity-20 transition-opacity">
                                  <Database className="w-12 h-12 text-amber-600" />
                              </div>
                              <div className="flex items-center gap-2 text-amber-600 mb-2">
                                  <Database className="w-4 h-4" />
                                  <span className="text-[10px] font-black uppercase tracking-[0.15em]">VLAN ID</span>
                              </div>
                              <div className="text-3xl font-black text-amber-800 drop-shadow-sm">{selectedDetails.vlan || 'N/A'}</div>
                              <div className="text-[10px] font-bold text-amber-600/60 mt-1">Virtual LAN Configuration</div>
                          </div>

                          <div className="bg-gradient-to-br from-slate-400/10 to-slate-600/10 border border-slate-200/50 p-6 rounded-3xl relative overflow-hidden group">
                              <div className="absolute top-0 right-0 p-3 opacity-10 group-hover:opacity-20 transition-opacity">
                                  <User className="w-12 h-12 text-slate-600" />
                              </div>
                              <div className="flex items-center gap-2 text-slate-600 mb-2">
                                  <User className="w-4 h-4" />
                                  <span className="text-[10px] font-black uppercase tracking-[0.15em]">Pelanggan</span>
                              </div>
                              <div className="text-xl font-black text-slate-800 truncate pr-4">{selectedDetails.name || '-'}</div>
                              <div className="text-[10px] font-bold text-slate-600/60 mt-1">Registered Customer Name</div>
                          </div>
                      </div>

                      {/* Dynamic Content: Table or Raw */}
                      <div className="relative">
                          <div className="flex items-center justify-between mb-4 px-2">
                              <h4 className="text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] flex items-center gap-3">
                                  <div className="w-1.5 h-1.5 rounded-full bg-indigo-500 animate-pulse"></div>
                                  {viewMode === 'table' ? 'Structured Configuration View' : 'OLT Command Logs (READ-ONLY)'}
                              </h4>
                          </div>

                          {viewMode === 'table' ? (
                               <div className="grid grid-cols-1 md:grid-cols-2 gap-4 animate-fadeIn">
                                   {parseOltLogs(selectedDetails.rawDetail).map((item, idx) => (
                                       <div key={idx} className="flex items-center justify-between bg-white border border-slate-100 p-4 rounded-2xl shadow-sm group hover:border-indigo-200 hover:shadow-md transition-all duration-300">
                                           <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider">{item.key}</span>
                                           <span className="text-xs font-bold text-slate-700 selection:bg-indigo-100">{item.value}</span>
                                       </div>
                                   ))}
                               </div>
                          ) : (
                              <div className="bg-[#0d1117] rounded-[2rem] p-8 shadow-2xl border border-slate-800 group relative">
                                  <pre className="text-indigo-400/90 font-mono text-[11px] leading-relaxed overflow-x-auto whitespace-pre-wrap max-h-[450px] custom-scrollbar">
                                      {selectedDetails.rawDetail || "Tidak ada log konfigurasi yang tersimpan dalam database."}
                                  </pre>
                              </div>
                          )}
                      </div>
                  </div>

                  {/* Footer */}
                  <div className="p-5 md:p-8 bg-slate-50/50 border-t border-slate-100 flex flex-col md:flex-row justify-between items-center gap-4">
                       <p className="text-[9px] md:text-[10px] font-bold text-slate-400 uppercase tracking-widest text-center">ZTE OLT Manager v3.1 Premium</p>
                       <button 
                          onClick={() => setShowDetailsModal(false)}
                          className="w-full md:w-auto bg-slate-800 text-white px-10 py-3.5 rounded-2xl font-bold text-xs hover:bg-slate-900 transition-all shadow-xl shadow-slate-900/20 active:scale-95"
                       >
                           TUTUP MODAL
                       </button>
                   </div>
              </div>
          </div>
      )}
    </div>
  );
};

export default MonitoringModule;