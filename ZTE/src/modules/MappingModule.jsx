import React, { useState, useEffect, useRef } from 'react';
import { MapContainer, TileLayer, Marker, Popup, Polyline, useMapEvents, useMap } from 'react-leaflet';
import L from 'leaflet';
import { Map as MapIcon, Plus, Trash2, Box, Navigation, Phone, Search, X, User, Hash, Router, Home, AlertCircle, Eye, EyeOff, MapPin, Table, Download, Printer, Globe, Edit } from 'lucide-react';

if (typeof window !== 'undefined' && L && L.Icon && L.Icon.Default) {
  delete L.Icon.Default.prototype._getIconUrl;
  L.Icon.Default.mergeOptions({
    iconRetinaUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon-2x.png',
    iconUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon.png',
    shadowUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-shadow.png',
  });
}

const ZoomHandler = ({ center }) => {
    const map = useMap();
    useEffect(() => {
        if (center && map && map.flyTo) {
            map.flyTo(center, 18, { duration: 1.5 });
        }
    }, [center, map]);
    return null;
};

const InvalidateSizeHandler = () => {
    const map = useMap();
    useEffect(() => {
        setTimeout(() => {
            map.invalidateSize();
        }, 300);
    }, [map]);
    return null;
};

// --- CUSTOM MODERN MARKERS ---
const createModernIcon = (type, isSelected) => {
    const colorClass = type === 'odp' ? 'bg-indigo-600' : 'bg-emerald-500';
    const shadowClass = type === 'odp' ? 'shadow-[0_0_15px_rgba(79,70,229,0.8)]' : 'shadow-[0_0_15px_rgba(16,185,129,0.8)]';
    const activeRing = isSelected ? 'ring-4 ring-white ring-offset-2 ring-offset-slate-900 border-2 border-white' : 'border-2 border-white';
    
    return L.divIcon({
        className: 'custom-div-icon',
        html: `<div class="w-4 h-4 rounded-full ${colorClass} ${shadowClass} ${activeRing} transition-all duration-300 animate-fadeIn"></div>`,
        iconSize: [16, 16],
        iconAnchor: [8, 8],
        popupAnchor: [0, -10]
    });
};

const MappingModule = ({ apiConfig }) => {
  const [nodes, setNodes] = useState([]);
  const [mode, setMode] = useState('view'); 
  const [selectedNode, setSelectedNode] = useState(null);
  
  const [showCables, setShowCables] = useState(true);
  const [showTableModal, setShowTableModal] = useState(false);

  const [searchTerm, setSearchTerm] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [mapCenter, setMapCenter] = useState(null);
  const [mapType, setMapType] = useState('streets'); 

  const [showModal, setShowModal] = useState(false);
  const [tempLatLong, setTempLatLong] = useState(null);
  const [isEditMode, setIsEditMode] = useState(false);
  const [editingNodeId, setEditingNodeId] = useState(null);
  const [formData, setFormData] = useState({ name: '', wa: '', pppoe: '', sn: '' });

  const [registeredOnus, setRegisteredOnus] = useState([]);

  const defaultPosition = [-6.2088, 106.8456]; 

  // Helper cerdas untuk mendapatkan URL backend yang aman (Localhost & Cloudflare)
  const getBackendUrl = () => {
      let url = apiConfig?.url || '';
      if (url === '/') return '';
      return url.replace(/\/$/, "");
  };

  useEffect(() => { 
      loadNodes(); 
      fetchRegisteredOnus(); 
  }, [apiConfig]);

  useEffect(() => {
      if (searchTerm.trim() === '') {
          setSearchResults([]);
      } else {
          const lower = searchTerm.toLowerCase();
          const results = nodes.filter(n => 
              n.name.toLowerCase().includes(lower) || 
              (n.pppoe_id && n.pppoe_id.toLowerCase().includes(lower)) ||
              (n.sn_modem && n.sn_modem.toLowerCase().includes(lower))
          );
          setSearchResults(results.slice(0, 5)); 
      }
  }, [searchTerm, nodes]);

  const handleSearchResultClick = (node) => {
      setMapCenter([node.lat, node.lng]);
      setSelectedNode(node);
      setSearchTerm(''); 
      setSearchResults([]);
      setShowTableModal(false);
  };

  const loadNodes = async () => {
      const backendUrl = getBackendUrl();
      try {
          const res = await fetch(`${backendUrl}/maps/nodes`);
          const data = await res.json();
          setNodes(data);
      } catch (e) { console.error("Map Load Error", e); }
  };

  const fetchRegisteredOnus = async () => {
      const backendUrl = getBackendUrl();
      try {
          const res = await fetch(`${backendUrl}/onus`);
          const data = await res.json();
          if (Array.isArray(data)) {
              const validData = data.filter(d => d.sn && d.sn.length > 5);
              setRegisteredOnus(validData);
          }
      } catch (e) { console.error("Failed to load registered ONUs", e); }
  };

  const saveNode = async (node) => {
      const backendUrl = getBackendUrl();
      try {
          await fetch(`${backendUrl}/maps/save`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(node)
          });
          loadNodes();
      } catch (e) { alert("Save failed"); }
  };

  const deleteNode = async (id) => {
      if(!window.confirm("Hapus titik dan kabel ini?")) return;
      const backendUrl = getBackendUrl();
      try {
          await fetch(`${backendUrl}/maps/delete`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id })
          });
          setNodes(prev => prev.filter(n => n.id !== id));
          if (selectedNode && selectedNode.id === id) setSelectedNode(null);
      } catch (e) { alert("Delete failed"); }
  };

  const startEdit = (node) => {
      setFormData({
          name: node.name,
          wa: node.wa_number || '',
          pppoe: node.pppoe_id || '',
          sn: node.sn_modem || ''
      });
      setEditingNodeId(node.id);
      setIsEditMode(true);
      setShowModal(true);
  };

  const handleSubmitOnt = () => {
      if (!formData.name) return alert("Nama Pelanggan wajib diisi!");
      
      const nodeToSave = isEditMode ? nodes.find(n => n.id === editingNodeId) : null;

      const newNode = {
          id: isEditMode ? editingNodeId : `ONT-${Date.now()}`,
          type: 'ont',
          name: formData.name,
          lat: isEditMode ? nodeToSave.lat : tempLatLong.lat,
          lng: isEditMode ? nodeToSave.lng : tempLatLong.lng,
          parent_id: isEditMode ? nodeToSave.parent_id : selectedNode.id,
          detail: 'Online',
          wa_number: formData.wa,
          pppoe_id: formData.pppoe,
          sn_modem: formData.sn
      };
      
      saveNode(newNode);
      setShowModal(false);
      setIsEditMode(false);
      setEditingNodeId(null);
      setFormData({ name: '', wa: '', pppoe: '', sn: '' });
      if (!isEditMode) {
          setMode('view');
          setSelectedNode(null);
      }
  };

  const getParentName = (parentId) => {
      const parent = nodes.find(n => n.id === parentId);
      return parent ? parent.name : '-';
  };

  const exportToCSV = () => {
      const ontNodes = nodes.filter(n => n.type === 'ont');
      let csvContent = "No,Nama Pelanggan,ID PPPoE,SN Modem,No WA,ODP Induk,Latitude,Longitude\n";
      
      ontNodes.forEach((node, index) => {
          const odp = getParentName(node.parent_id);
          const row = `${index + 1},"${node.name}","${node.pppoe_id || ''}","${node.sn_modem || ''}","${node.wa_number || ''}","${odp}",${node.lat},${node.lng}`;
          csvContent += row + "\n";
      });

      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.setAttribute("href", url);
      link.setAttribute("download", `Data_Mapping_Pelanggan_${new Date().toISOString().slice(0,10)}.csv`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
  };

  const exportToPDF = () => {
      const ontNodes = nodes.filter(n => n.type === 'ont');
      const printWindow = window.open('', '', 'height=700,width=900');
      let html = `<html><head><title>Laporan Mapping Pelanggan</title>`;
      html += `<style>
          body { font-family: sans-serif; padding: 20px; } 
          table { width: 100%; border-collapse: collapse; margin-top: 20px; font-size: 12px; } 
          th, td { border: 1px solid #ddd; padding: 8px; text-align: left; } 
          th { background-color: #f2f2f2; }
          h2 { margin-bottom: 5px; color: #333; }
          .meta { font-size: 12px; color: #666; margin-bottom: 20px; }
      </style>`;
      html += `</head><body><h2>Data Mapping Pelanggan (ONT)</h2><div class="meta">Dicetak pada: ${new Date().toLocaleString('id-ID')} | Total Titik: ${ontNodes.length} Pelanggan</div>`;
      html += `<table><thead><tr><th>No</th><th>Nama Pelanggan</th><th>PPPoE</th><th>SN Modem</th><th>ODP Induk</th><th>Koordinat GPS</th></tr></thead><tbody>`;
      
      ontNodes.forEach((n, i) => {
          const odp = getParentName(n.parent_id);
          html += `<tr>
              <td>${i + 1}</td>
              <td><b>${n.name}</b></td>
              <td>${n.pppoe_id || '-'}</td>
              <td>${n.sn_modem || '-'}</td>
              <td>${odp}</td>
              <td>${n.lat}, ${n.lng}</td>
          </tr>`;
      });
      
      html += `</tbody></table></body></html>`;
      printWindow.document.write(html);
      printWindow.document.close();
      printWindow.focus();
      setTimeout(() => { printWindow.print(); }, 500); 
  };

  const MapEvents = () => {
      useMapEvents({
          click(e) {
              if (mode === 'add_odp') {
                  const name = window.prompt("Nama ODP Baru:");
                  if (name) {
                      const newNode = {
                          id: `ODP-${Date.now()}`,
                          type: 'odp',
                          name: name,
                          lat: e.latlng.lat,
                          lng: e.latlng.lng,
                          parent_id: (selectedNode && selectedNode.type === 'odp') ? selectedNode.id : null,
                          detail: 'Active',
                          wa_number: ''
                      };
                      saveNode(newNode);
                      setMode('view');
                      setSelectedNode(null);
                  }
              }
              else if (mode === 'add_ont' && selectedNode && selectedNode.type === 'odp') {
                  setTempLatLong(e.latlng);
                  setShowModal(true);
              }
          }
      });
      return null;
  };

  return (
    <div className="relative h-[calc(100vh-120px)] w-full overflow-hidden animate-fadeIn">
        
        {/* Floating Controls Top Center */}
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-[1000] flex gap-2">
            <div className="bg-white/90 backdrop-blur-md p-1 rounded-2xl shadow-xl border border-white/20 flex gap-1">
                <button onClick={() => { setMode('view'); setSelectedNode(null); }} className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center transition-all ${mode === 'view' ? 'bg-indigo-600 text-white shadow-lg' : 'text-slate-600 hover:bg-white'}`}><Navigation className="w-4 h-4 mr-2"/> View</button>
                <button onClick={() => setMode('add_odp')} className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center transition-all ${mode === 'add_odp' ? 'bg-emerald-600 text-white shadow-lg' : 'text-slate-600 hover:bg-white'}`}><Box className="w-4 h-4 mr-2"/> {selectedNode?.type === 'odp' ? 'Sambung ODP' : 'Tambah ODP'}</button>
                {selectedNode && selectedNode.type === 'odp' && (
                    <button onClick={() => setMode('add_ont')} className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center bg-fuchsia-600 text-white shadow-lg animate-pulse`}><Plus className="w-4 h-4 mr-2"/> Tarik Pelanggan</button>
                )}
            </div>
        </div>

        {/* Floating Controls Sidebar Left */}
        <div className="absolute top-4 left-4 z-[1000] flex flex-col gap-2">
            <div className="bg-white/90 backdrop-blur-md rounded-2xl shadow-xl border border-white/20 w-80 p-1">
                <div className="flex items-center px-4 py-3">
                    <Search className="w-4 h-4 text-slate-400 mr-3"/>
                    <input 
                        className="flex-1 text-sm outline-none bg-transparent font-medium" 
                        placeholder="Search mapping..."
                        value={searchTerm}
                        onChange={(e) => setSearchTerm(e.target.value)}
                    />
                    {searchTerm && <button onClick={()=>setSearchTerm('')} className="bg-slate-100 p-1 rounded-full"><X className="w-3 h-3 text-slate-400"/></button>}
                </div>
                {searchResults.length > 0 && (
                    <div className="mt-1 border-t border-slate-100/50 max-h-64 overflow-auto custom-scrollbar">
                        {searchResults.map(res => (
                            <button 
                                key={res.id} 
                                onClick={() => handleSearchResultClick(res)}
                                className="w-full text-left px-5 py-3 text-xs hover:bg-indigo-50 border-b border-white/20 last:border-0 transition-colors"
                            >
                                <div className="font-bold text-slate-800">{res.name}</div>
                                <div className="text-[10px] text-slate-400 flex gap-2 mt-0.5">
                                    <span className="uppercase">{res.type}</span>
                                    {res.pppoe_id && <span>• {res.pppoe_id}</span>}
                                </div>
                            </button>
                        ))}
                    </div>
                )}
            </div>

            <div className="flex gap-2">
                <button onClick={() => setShowCables(!showCables)} className={`p-3 rounded-2xl shadow-xl border border-white/20 backdrop-blur-xl transition-all ${showCables ? 'bg-indigo-600 text-white' : 'bg-white/80 text-slate-400 hover:text-slate-600'}`}>
                    {showCables ? <Eye className="w-5 h-5"/> : <EyeOff className="w-5 h-5"/>}
                </button>
                <button onClick={() => setShowTableModal(true)} className="p-3 bg-white/80 backdrop-blur-xl text-slate-600 rounded-2xl shadow-xl border border-white/20 hover:bg-indigo-600 hover:text-white transition-all">
                    <Table className="w-5 h-5"/>
                </button>
                <button 
                  onClick={() => setMapType(mapType === 'streets' ? 'satellite' : 'streets')} 
                  className={`p-3 rounded-2xl shadow-xl border border-white/20 backdrop-blur-xl transition-all ${mapType === 'satellite' ? 'bg-amber-500 text-white' : 'bg-white/80 text-slate-600 hover:text-amber-600'}`}
                  title="Switch Map Type"
                >
                    <Globe className="w-5 h-5"/>
                </button>
            </div>
        </div>

        {/* Side Detail Panel (Right) */}
        {selectedNode && (
            <div className="absolute top-4 bottom-4 right-4 w-80 z-[1000] bg-white/90 backdrop-blur-2xl rounded-[32px] shadow-2xl border border-white/20 p-6 flex flex-col animate-slideInRight">
                <div className="flex justify-between items-start mb-6">
                    <div className={`p-3 rounded-2xl ${selectedNode.type === 'odp' ? 'bg-indigo-100 text-indigo-600' : 'bg-emerald-100 text-emerald-600'}`}>
                        {selectedNode.type === 'odp' ? <Box className="w-6 h-6"/> : <Home className="w-6 h-6"/>}
                    </div>
                    <button onClick={() => setSelectedNode(null)} className="p-2 hover:bg-slate-100 rounded-full text-slate-400 transition-colors"><X className="w-5 h-5"/></button>
                </div>

                <div className="mb-8">
                    <span className="text-[10px] font-black uppercase tracking-[0.2em] text-slate-400 mb-1 block">{selectedNode.type} Information</span>
                    <h2 className="text-2xl font-black text-slate-800 leading-tight mb-2">{selectedNode.name}</h2>
                    <div className="flex items-center text-xs font-bold text-slate-400">
                        <MapPin className="w-3 h-3 mr-1 text-red-400"/> {selectedNode.lat.toFixed(6)}, {selectedNode.lng.toFixed(6)}
                    </div>
                </div>

                <div className="space-y-4 flex-1">
                    {selectedNode.type === 'ont' && (
                        <>
                            <div className="bg-slate-50/50 p-4 rounded-2xl border border-slate-100">
                                <label className="text-[9px] font-black text-slate-400 uppercase tracking-widest mb-1 block">PPPoE & Modem</label>
                                <div className="text-sm font-bold text-slate-600 flex items-center mb-1"><User className="w-4 h-4 mr-2 text-indigo-400"/> {selectedNode.pppoe_id || 'N/A'}</div>
                                <div className="text-sm font-mono text-slate-500 flex items-center"><Router className="w-4 h-4 mr-2 text-indigo-400"/> {selectedNode.sn_modem || 'N/A'}</div>
                            </div>
                            {selectedNode.wa_number && (
                                <a href={`https://wa.me/${selectedNode.wa_number}`} target="_blank" rel="noreferrer" className="flex items-center justify-center gap-2 p-4 bg-emerald-500 text-white rounded-2xl font-bold shadow-lg shadow-emerald-200 hover:bg-emerald-600 transition-all">
                                    <Phone className="w-5 h-5"/> Chat WhatsApp
                                </a>
                            )}
                        </>
                    )}
                    
                    {selectedNode.type === 'odp' && (
                        <div className="bg-slate-50/50 p-4 rounded-2xl border border-slate-100">
                             <label className="text-[9px] font-black text-slate-400 uppercase tracking-widest mb-1 block">Status ODP</label>
                             <div className="flex items-center gap-2">
                                <div className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></div>
                                <span className="text-sm font-bold text-slate-600">Terhubung & Aktif</span>
                             </div>
                        </div>
                    )}
                </div>

                <div className="pt-6 border-t border-slate-100 space-y-2">
                    <button onClick={() => startEdit(selectedNode)} className="w-full flex items-center justify-center gap-2 p-3 text-amber-600 font-bold hover:bg-amber-50 rounded-2xl transition-all">
                        <Edit className="w-4 h-4"/> Edit Detail
                    </button>
                    <a href={`https://www.google.com/maps?q=${selectedNode.lat},${selectedNode.lng}`} target="_blank" rel="noreferrer" className="w-full flex items-center justify-center gap-2 p-3 text-indigo-600 font-bold hover:bg-indigo-50 rounded-2xl transition-all">
                        <Navigation className="w-4 h-4"/> Google Maps
                    </a>
                    <button onClick={() => deleteNode(selectedNode.id)} className="w-full flex items-center justify-center gap-2 p-3 text-red-400 font-bold hover:bg-red-50 rounded-2xl transition-all">
                        <Trash2 className="w-4 h-4"/> Hapus Titik
                    </button>
                </div>
            </div>
        )}

        {/* Map Container */}
        <div className="absolute inset-0 z-0">
            <MapContainer center={defaultPosition} zoom={13} style={{ height: '100%', width: '100%' }} zoomControl={false}>
                {mapType === 'streets' ? (
                    <TileLayer
                        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
                    />
                ) : (
                    <TileLayer
                        url="https://mt1.google.com/vt/lyrs=s&x={x}&y={y}&z={z}"
                        attribution='&copy; Google Maps'
                    />
                )}
                
                <InvalidateSizeHandler />
                <MapEvents />
                {mapCenter && <ZoomHandler center={mapCenter} />}

                {/* Nodes rendering */}
                {nodes.map(node => (
                    <Marker 
                        key={node.id} 
                        position={[node.lat, node.lng]} 
                        icon={createModernIcon(node.type, selectedNode?.id === node.id)}
                        eventHandlers={{ click: () => { setSelectedNode(node); } }}
                    >
                    </Marker>
                ))}

                {/* Cables rendering */}
                {showCables && nodes.filter(n => n.parent_id).map(node => {
                    const parent = nodes.find(p => p.id === node.parent_id);
                    if (parent) {
                        const isOdpLink = node.type === 'odp' && parent.type === 'odp';
                        return (
                            <Polyline 
                                key={`line-${node.id}`}
                                positions={[[parent.lat, parent.lng], [node.lat, node.lng]]}
                                pathOptions={{ 
                                    color: isOdpLink ? '#818cf8' : '#cbd5e1', 
                                    weight: isOdpLink ? 4 : 2, 
                                    opacity: 0.8,
                                    dashArray: isOdpLink ? null : '6, 12', 
                                    className: 'fiber-line-anim' 
                                }}
                            />
                        )
                    }
                    return null;
                })}
            </MapContainer>
        </div>

        {/* Modals for Adding Data */}
        {showModal && (
            <div className="fixed inset-0 z-[3000] bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
                <div className="bg-white rounded-[32px] shadow-2xl p-8 w-full max-w-md animate-fadeIn">
                    <div className="flex items-center gap-4 mb-6">
                        <div className="p-3 bg-fuchsia-100 text-fuchsia-600 rounded-2xl">
                            {isEditMode ? <Edit className="w-6 h-6"/> : <Home className="w-6 h-6"/>}
                        </div>
                        <h3 className="text-xl font-black text-slate-800 tracking-tight">{isEditMode ? 'Edit Data Pelanggan' : 'Tambah Pelanggan'}</h3>
                    </div>
                    
                    <div className="space-y-4">
                        <div>
                            <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1.5 block">Nama Pelanggan</label>
                            <input value={formData.name} onChange={e=>setFormData({...formData, name:e.target.value})} className="w-full p-3 border border-slate-200 rounded-2xl text-sm font-bold bg-slate-50 focus:bg-white focus:ring-4 focus:ring-fuchsia-100 outline-none transition-all" placeholder="Masukkan nama..."/>
                        </div>
                        <div>
                            <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1.5 block">No WhatsApp (628...)</label>
                            <input value={formData.wa} onChange={e=>setFormData({...formData, wa:e.target.value})} className="w-full p-3 border border-slate-200 rounded-2xl text-sm font-bold bg-slate-50 focus:bg-white focus:ring-4 focus:ring-emerald-100 outline-none transition-all" placeholder="628xxx"/>
                        </div>
                        <div className="grid grid-cols-2 gap-4">
                            <div>
                                <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1.5 block">ID PPPoE</label>
                                <input value={formData.pppoe} onChange={e=>setFormData({...formData, pppoe:e.target.value})} className="w-full p-3 border border-slate-200 rounded-2xl text-sm font-bold bg-slate-50 focus:bg-white focus:ring-4 focus:ring-indigo-100 outline-none transition-all" placeholder="user@billing"/>
                            </div>
                            <div>
                                <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1.5 block">SN Modem</label>
                                <input 
                                    list="sn-list"
                                    value={formData.sn} 
                                    onChange={e=>setFormData({...formData, sn:e.target.value})} 
                                    className="w-full p-3 border border-slate-200 rounded-2xl text-sm font-mono bg-slate-50 focus:bg-white outline-none transition-all" 
                                    placeholder="ZTEGC..."
                                />
                                <datalist id="sn-list">
                                    {registeredOnus.map((onu, idx) => (
                                        <option key={idx} value={onu.sn}>
                                            {onu.sn} - {onu.rack}/{onu.shelf}/{onu.slot}/{onu.port}:{onu.index}
                                        </option>
                                    ))}
                                </datalist>
                            </div>
                        </div>
                    </div>
                    
                    <div className="flex gap-3 mt-8">
                        <button onClick={()=>{setShowModal(false); setIsEditMode(false);}} className="flex-1 py-4 text-slate-500 font-bold hover:bg-slate-100 rounded-2xl transition-all">Batal</button>
                        <button onClick={handleSubmitOnt} className="flex-1 py-4 bg-slate-900 text-white font-bold rounded-2xl hover:bg-black shadow-lg shadow-slate-200 transition-all">{isEditMode ? 'Update Data' : 'Simpan Titik'}</button>
                    </div>
                </div>
            </div>
        )}

        {showTableModal && (
            <div className="fixed inset-0 z-[2000] bg-slate-900/60 flex flex-col items-center justify-center p-4 sm:p-6 backdrop-blur-sm">
                <div className="bg-white rounded-[40px] shadow-2xl w-full max-w-6xl max-h-[90vh] flex flex-col animate-fadeIn overflow-hidden border border-white/20">
                    <div className="p-8 border-b border-slate-100 flex justify-between items-center bg-slate-50">
                        <div>
                            <h2 className="text-2xl font-black text-slate-800 flex items-center tracking-tight"><Table className="w-6 h-6 mr-3 text-indigo-600"/> Data Mapping</h2>
                            <p className="text-xs text-slate-400 font-bold mt-1">Total Mapped: {nodes.filter(n => n.type === 'ont').length} Pelanggan</p>
                        </div>
                        <div className="flex items-center gap-3">
                            <button onClick={exportToCSV} className="px-5 py-3 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 rounded-2xl text-sm font-bold flex items-center transition-colors">
                                <Download className="w-4 h-4 mr-2"/> Export Excel
                            </button>
                            <button onClick={exportToPDF} className="px-5 py-3 bg-slate-900 text-white hover:bg-black rounded-2xl text-sm font-bold flex items-center transition-colors shadow-lg shadow-slate-200">
                                <Printer className="w-4 h-4 mr-2"/> Print PDF
                            </button>
                            <button onClick={() => setShowTableModal(false)} className="p-3 text-slate-400 hover:text-slate-800 hover:bg-slate-200 rounded-full transition-colors ml-4">
                                <X className="w-6 h-6"/>
                            </button>
                        </div>
                    </div>
                    
                    <div className="flex-1 overflow-auto p-0">
                        <table className="w-full text-left text-sm whitespace-nowrap">
                            <thead className="bg-slate-100 text-slate-500 sticky top-0 shadow-sm z-10">
                                <tr>
                                    <th className="px-8 py-5 font-black uppercase text-[10px] tracking-widest">No</th>
                                    <th className="px-8 py-5 font-black uppercase text-[10px] tracking-widest">Nama Pelanggan</th>
                                    <th className="px-8 py-5 font-black uppercase text-[10px] tracking-widest">ID PPPoE / SN</th>
                                    <th className="px-8 py-5 font-black uppercase text-[10px] tracking-widest">ODP Induk</th>
                                    <th className="px-8 py-5 font-black uppercase text-[10px] tracking-widest">Koordinat</th>
                                    <th className="px-8 py-5 font-black uppercase text-[10px] tracking-widest text-right">Aksi</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                                {nodes.filter(n => n.type === 'ont').length === 0 ? (
                                    <tr><td colSpan="6" className="text-center py-20 text-slate-400 italic font-medium">Belum ada data pelanggan yang ter-mapping.</td></tr>
                                ) : (
                                    nodes.filter(n => n.type === 'ont').map((node, index) => (
                                        <tr key={node.id} className="hover:bg-slate-50 transition-colors">
                                            <td className="px-8 py-4 font-mono text-slate-400">{index + 1}</td>
                                            <td className="px-8 py-4">
                                                <div className="font-black text-slate-800 text-base">{node.name}</div>
                                                {node.wa_number && <div className="text-xs text-emerald-600 font-bold mt-0.5 flex items-center"><Phone className="w-3 h-3 inline mr-1"/>{node.wa_number}</div>}
                                            </td>
                                            <td className="px-8 py-4">
                                                <div className="text-indigo-600 font-bold">{node.pppoe_id || '-'}</div>
                                                <div className="text-[10px] text-slate-400 font-black mt-0.5 tracking-wider">{node.sn_modem || '-'}</div>
                                            </td>
                                            <td className="px-8 py-4">
                                                <div className="px-3 py-1 bg-slate-100 text-slate-600 rounded-lg text-xs font-bold inline-block">{getParentName(node.parent_id)}</div>
                                            </td>
                                            <td className="px-8 py-4 text-[11px] font-mono text-slate-400">
                                                {node.lat.toFixed(6)}, {node.lng.toFixed(6)}
                                            </td>
                                            <td className="px-8 py-4 text-right">
                                                <div className="flex justify-end gap-2">
                                                    <button 
                                                        onClick={() => handleSearchResultClick(node)} 
                                                        className="p-2 bg-indigo-50 text-indigo-600 hover:bg-indigo-600 hover:text-white rounded-xl transition-all"
                                                        title="Lihat Peta"
                                                    >
                                                        <MapIcon className="w-4 h-4"/>
                                                    </button>
                                                    <button 
                                                        onClick={() => startEdit(node)} 
                                                        className="p-2 bg-amber-50 text-amber-600 hover:bg-amber-600 hover:text-white rounded-xl transition-all"
                                                        title="Edit Data"
                                                    >
                                                        <Edit className="w-4 h-4"/>
                                                    </button>
                                                    <button 
                                                        onClick={() => { if(window.confirm('Hapus mapping ini?')) deleteNode(node.id); }} 
                                                        className="p-2 bg-red-50 text-red-600 hover:bg-red-600 hover:text-white rounded-xl transition-all"
                                                        title="Hapus"
                                                    >
                                                        <Trash2 className="w-4 h-4"/>
                                                    </button>
                                                </div>
                                            </td>
                                        </tr>
                                    ))
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        )}
    </div>
  );
};

export default MappingModule;