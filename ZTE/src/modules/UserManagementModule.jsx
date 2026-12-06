import React, { useState, useEffect } from 'react';
import { User, Shield, Trash2, UserPlus, Key, Clock, ShieldCheck, ShieldAlert, Hammer, Edit2 } from 'lucide-react';

const UserManagementModule = ({ apiConfig }) => {
  const [users, setUsers] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editId, setEditId] = useState(null);
  const [formData, setFormData] = useState({ username: '', password: '', role: 'Admin' });
  const [message, setMessage] = useState({ text: '', type: '' });

  const fetchUsers = async () => {
    setIsLoading(true);
    try {
      const res = await fetch(`${apiConfig.url}/users`);
      const data = await res.json();
      setUsers(data);
    } catch (err) {
      console.error("Gagal load users:", err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchUsers();
  }, [apiConfig.url]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    try {
      const url = isEditing ? `${apiConfig.url}/users/${editId}` : `${apiConfig.url}/users`;
      const method = isEditing ? 'PUT' : 'POST';
      
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(formData)
      });
      const data = await res.json();
      
      if (data.success) {
        setMessage({ text: `User berhasil ${isEditing ? 'diperbarui' : 'ditambahkan'}!`, type: 'success' });
        setShowModal(false);
        resetForm();
        fetchUsers();
      } else {
        setMessage({ text: data.error, type: 'error' });
      }
    } catch (err) {
      setMessage({ text: `Gagal ${isEditing ? 'memperbarui' : 'menambah'} user.`, type: 'error' });
    }
  };

  const resetForm = () => {
    setFormData({ username: '', password: '', role: 'Admin' });
    setIsEditing(false);
    setEditId(null);
  };

  const openAddModal = () => {
    resetForm();
    setShowModal(true);
  };

  const handleEdit = (user) => {
    setFormData({ username: user.username, password: '', role: user.role });
    setIsEditing(true);
    setEditId(user.id);
    setShowModal(true);
  };

  const handleDeleteUser = async (id) => {
    if (!window.confirm('Yakin ingin menghapus user ini?')) return;
    try {
      const res = await fetch(`${apiConfig.url}/users/${id}`, { method: 'DELETE' });
      const data = await res.json();
      if (data.success) {
        setMessage({ text: 'User berhasil dihapus!', type: 'success' });
        fetchUsers();
      }
    } catch (err) {
      setMessage({ text: 'Gagal menghapus user.', type: 'error' });
    }
  };

  const getRoleIcon = (role) => {
    switch(role) {
      case 'Superadmin': return <ShieldCheck className="w-4 h-4 text-purple-500" />;
      case 'Admin': return <Shield className="w-4 h-4 text-blue-500" />;
      case 'Teknisi': return <Hammer className="w-4 h-4 text-orange-500" />;
      default: return <User className="w-4 h-4 text-slate-400" />;
    }
  };

  return (
    <div className="space-y-6 animate-fadeIn">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-slate-800">Manajemen User</h2>
          <p className="text-slate-500 text-sm">Kelola akses akun Superadmin, Admin, dan Teknisi.</p>
        </div>
        <button 
          onClick={openAddModal}
          className="flex items-center justify-center bg-blue-600 hover:bg-blue-700 text-white px-4 py-2.5 rounded-xl font-bold shadow-lg shadow-blue-500/20 transition-all border-b-2 border-blue-800"
        >
          <UserPlus className="w-4 h-4 mr-2" /> Tambah User Baru
        </button>
      </div>

      {message.text && (
        <div className={`p-4 rounded-xl flex items-center transition-all ${message.type === 'success' ? 'bg-green-50 text-green-700 border border-green-200' : 'bg-red-50 text-red-700 border border-red-200'}`}>
          {message.text}
          <button onClick={() => setMessage({text:'', type:''})} className="ml-auto text-xs opacity-50 hover:opacity-100">Tutup</button>
        </div>
      )}

      <div className="bg-white rounded-3xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead className="bg-slate-50 border-b border-slate-200">
              <tr>
                <th className="px-6 py-4 text-xs font-bold text-slate-500 uppercase">User</th>
                <th className="px-6 py-4 text-xs font-bold text-slate-500 uppercase">Role</th>
                <th className="px-6 py-4 text-xs font-bold text-slate-500 uppercase">Last Login</th>
                <th className="px-6 py-4 text-xs font-bold text-slate-500 uppercase text-right">Aksi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {isLoading ? (
                <tr><td colSpan="4" className="px-6 py-10 text-center text-slate-400">Loading data user...</td></tr>
              ) : users.length === 0 ? (
                <tr><td colSpan="4" className="px-6 py-10 text-center text-slate-400">Belum ada user tambahan.</td></tr>
              ) : users.map(u => (
                <tr key={u.id} className="hover:bg-slate-50/50 transition-colors">
                  <td className="px-6 py-4">
                    <div className="flex items-center">
                      <div className="w-10 h-10 rounded-full bg-slate-100 flex items-center justify-center mr-3">
                        <User className="w-5 h-5 text-slate-400" />
                      </div>
                      <div className="font-bold text-slate-700">{u.username}</div>
                    </div>
                  </td>
                  <td className="px-6 py-4">
                    <div className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-bold ${
                      u.role === 'Superadmin' ? 'bg-purple-100 text-purple-700' :
                      u.role === 'Admin' ? 'bg-blue-100 text-blue-700' : 'bg-orange-100 text-orange-700'
                    }`}>
                      {getRoleIcon(u.role)}
                      <span className="ml-1.5">{u.role}</span>
                    </div>
                  </td>
                  <td className="px-6 py-4 text-sm text-slate-500">
                    {u.last_login ? new Date(u.last_login).toLocaleString('id-ID') : 'Belum pernah login'}
                  </td>
                  <td className="px-6 py-4 text-right flex justify-end gap-2">
                    <button 
                      onClick={() => handleEdit(u)}
                      className="p-2 text-slate-400 hover:text-blue-500 hover:bg-blue-50 rounded-lg transition-all"
                      title="Edit User"
                    >
                      <Edit2 className="w-4 h-4" />
                    </button>
                    <button 
                      onClick={() => handleDeleteUser(u.id)}
                      className="p-2 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-all"
                      title="Hapus User"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fadeIn">
          <div className="bg-white w-full max-w-md rounded-3xl shadow-2xl overflow-hidden animate-slideUp">
            <div className="p-6 border-b border-slate-100 flex items-center justify-between bg-slate-50">
              <h3 className="font-bold text-lg text-slate-800 flex items-center">
                {isEditing ? <Edit2 className="w-5 h-5 mr-2 text-blue-600" /> : <UserPlus className="w-5 h-5 mr-2 text-blue-600" />} 
                {isEditing ? 'Edit Akun User' : 'Tambah User Baru'}
              </h3>
              <button onClick={() => setShowModal(false)} className="text-slate-400 hover:text-slate-600 text-2xl font-light">×</button>
            </div>
            <form onSubmit={handleSubmit} className="p-6 space-y-4">
              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-500 uppercase">Username</label>
                <input 
                  type="text" required
                  value={formData.username}
                  onChange={e => setFormData({...formData, username: e.target.value})}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5 outline-none focus:ring-2 focus:ring-blue-500 transition-all font-medium"
                  placeholder="Masukkan username..."
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-500 uppercase">
                  Password {isEditing && <span className="text-slate-400 font-normal italic">(Kosongkan jika tidak diubah)</span>}
                </label>
                <div className="relative">
                  <Key className="absolute left-3 top-3 w-4 h-4 text-slate-400" />
                  <input 
                    type="password" required={!isEditing}
                    value={formData.password}
                    onChange={e => setFormData({...formData, password: e.target.value})}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-10 pr-4 py-2.5 outline-none focus:ring-2 focus:ring-blue-500 transition-all"
                    placeholder={isEditing ? "••••••••" : "Minimal 6 karakter..."}
                  />
                </div>
              </div>
              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-500 uppercase">Role / Hak Akses</label>
                <select 
                  value={formData.role}
                  onChange={e => setFormData({...formData, role: e.target.value})}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5 outline-none focus:ring-2 focus:ring-blue-500 transition-all font-medium"
                >
                  <option value="Superadmin">Superadmin (Full Access)</option>
                  <option value="Admin">Admin (Operasional)</option>
                  <option value="Teknisi">Teknisi (Lapangan)</option>
                </select>
              </div>
              <div className="pt-4 flex gap-3">
                <button 
                  type="button"
                  onClick={() => setShowModal(false)}
                  className="flex-1 px-4 py-3 rounded-xl border border-slate-200 font-bold text-slate-600 hover:bg-slate-50 transition-all"
                >
                  Batal
                </button>
                <button 
                  type="submit"
                  className="flex-1 px-4 py-3 rounded-xl bg-blue-600 text-white font-bold shadow-lg shadow-blue-500/20 hover:bg-blue-700 transition-all border-b-2 border-blue-800"
                >
                  {isEditing ? 'Perbarui User' : 'Simpan User'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default UserManagementModule;
