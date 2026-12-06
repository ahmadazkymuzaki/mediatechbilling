# Dokumentasi Skema Database & Entity-Relationship Diagram (ERD) - MediaTech Digital

Sistem database MediaTech Digital menggunakan **SQLite3** sebagai mesin penyimpanan utama dengan arsitektur relasional yang kokoh, dilengkapi dengan integritas kunci asing (*foreign keys*), indeks performa tinggi, dan pemicu otomatis (*triggers*).

---

## 📊 1. Entity-Relationship Diagram (ERD) - Mermaid

Diagram di bawah ini dirancang menggunakan format **Mermaid**. Anda bisa membukanya dengan ekstensi Markdown Preview di VS Code atau menyalin kodenya ke [Mermaid Live Editor](https://mermaid.live) untuk mengekspornya menjadi gambar PNG/PDF berkualitas tinggi untuk laporan tugas Anda.

```mermaid
erDiagram
    %% Auth & Staff
    users {
        int id PK
        string username
        string password
        string role
        string name
        string phone_number
        boolean is_active
        decimal base_salary
    }
    
    admins {
        int id PK
        string username
        string password
        string phone_number
        boolean is_two_factor_enabled
    }
    
    technicians {
        int id PK
        string name
        string phone
        string role
        string username
        string password
        boolean is_active
        decimal base_salary
    }
    
    agents {
        int id PK
        string username
        string name
        string phone
        string password
        decimal commission_rate
        string status
    }

    %% Network Infrastructure
    routers {
        int id PK
        string name
        string ip_address
        int api_port
        string username
        string password
        boolean is_active
    }
    
    olts {
        int id PK
        string name
        string ip_address
        int web_port
        int snmp_port
        string snmp_community
        string brand
    }
    
    olt_onus {
        int id PK
        int olt_id FK
        string onu_index
        int onu_id
        string sn
        string rx_power
        string status
        int customer_id FK
    }
    
    odps {
        int id PK
        string name
        string code
        decimal latitude
        decimal longitude
        int capacity
        int used_ports
        string status
        int parent_odp_id FK
    }
    
    odp_connections {
        int id PK
        int from_odp_id FK
        int to_odp_id FK
        string connection_type
        decimal cable_length
        string status
    }
    
    onu_devices {
        int id PK
        string name
        string serial_number
        string mac_address
        string ip_address
        string status
        int customer_id FK
        int odp_id FK
    }
    
    cable_routes {
        int id PK
        int customer_id FK
        int odp_id FK
        decimal cable_length
        string status
        int port_number
    }

    %% Products & Customers
    packages {
        int id PK
        int router_id FK
        string name
        string speed
        decimal price
        decimal tax_rate
        boolean is_active
    }
    
    customers {
        int id PK
        int router_id FK
        int package_id FK
        string username
        string name
        string phone
        string status
        datetime join_date
        int billing_day
        decimal wallet_balance
        int odp_id FK
        int onu_id FK
    }
    
    package_mutations {
        int id PK
        int customer_id FK
        int old_package_id FK
        int new_package_id FK
        decimal old_price
        decimal new_price
        string mutation_type
        date effective_date
    }

    %% Billing & Transactions
    invoices {
        int id PK
        int customer_id FK
        int package_id FK
        string invoice_number
        int month
        int year
        decimal amount
        decimal tax_rate
        int discount
        date due_date
        string status
        datetime payment_date
        string payment_method
        int collector_id FK
    }
    
    payments {
        int id PK
        int invoice_id FK
        decimal amount
        datetime payment_date
        string payment_method
        string payment_type
        int collector_id FK
        decimal commission_amount
        string remittance_status
    }
    
    transactions {
        int id PK
        int invoice_id FK
        int customer_id FK
        int payment_id FK
        string type
        string category
        decimal amount
        string payment_method
        int collector_id FK
        int admin_id FK
        string status
    }
    
    finance_accounts {
        int id PK
        string name
        string type
        string account_number
        decimal current_balance
        boolean is_active
    }

    installation_jobs {
        int id PK
        string job_number
        string customer_name
        string customer_phone
        int package_id FK
        date installation_date
        int assigned_technician_id FK
        string status
    }

    %% Relationships Mapping
    routers ||--o{ customers : "manages"
    routers ||--o{ packages : "configures"
    packages ||--o{ customers : "assigned_to"
    customers ||--o{ invoices : "billed_by"
    packages ||--o{ invoices : "applied_in"
    invoices ||--o{ payments : "paid_by"
    invoices ||--o{ transactions : "records_in"
    customers ||--o{ package_mutations : "undergoes"
    packages ||--o{ package_mutations : "from_to"
    
    olts ||--o{ olt_onus : "monitors"
    odps ||--o{ odp_connections : "connects_from"
    odps ||--o{ odp_connections : "connects_to"
    odps ||--o{ odps : "sub-branches"
    
    customers ||--o{ onu_devices : "holds"
    odps ||--o{ onu_devices : "terminates"
    customers ||--o{ cable_routes : "routed_by"
    odps ||--o{ cable_routes : "linked_to"
    
    packages ||--o{ installation_jobs : "requires"
    technicians ||--o{ installation_jobs : "executes"
```

---

## 📂 2. Penjelasan Detail Entitas Utama & Atribut

### A. Core Authentication & Staff
1. **`users` (Pengguna Multi-Role)**:
   * **Deskripsi**: Menyimpan data staf yang memiliki akses ke dashboard dengan hak akses dinamis (Admin, Kolektor, Teknisi).
   * **Atribut Utama**: `id` (PK), `username` (Unique), `password` (Hashed Bcrypt), `role` (Admin/Collector/Technician), `name`, `base_salary`.
2. **`admins` (Administrator Sistem Utama)**:
   * **Deskripsi**: Entitas khusus administrator dengan proteksi 2-Factor Authentication (2FA) via WhatsApp OTP untuk pengamanan data billing sensitif.
3. **`technicians` (Teknisi Lapangan)**:
   * **Deskripsi**: Menyimpan profil staf lapangan untuk penugasan instalasi baru, perbaikan gangguan, dan area layanan mereka.
4. **`agents` (Agen Voucher)**:
   * **Deskripsi**: Menyimpan data pihak ketiga/mitra yang menjual voucher WiFi hotspot portable dengan sistem komisi.

### B. Infrastruktur & Jaringan (NMS)
1. **`routers`**:
   * **Deskripsi**: Informasi koneksi router MikroTik (IP, Port API, Kredensial). Router digunakan untuk prapembuatan (auto-provisioning) PPPoE/Hotspot user dan pemutusan isolir otomatis.
2. **`olts` & `olt_onus`**:
   * **Deskripsi**: Data perangkat Optical Line Terminal (GPON/EPON) dan status redaman optik (RX Power) modem pelanggan secara *real-time*.
3. **`odps` & `odp_connections`**:
   * **Deskripsi**: Optical Distribution Point (lokasi kotak ODP, kapasitas port, port yang terpakai) untuk pemetaan peta ODP (Google Maps) dan topologi kabel fiber.
4. **`onu_devices` & `cable_routes`**:
   * **Deskripsi**: Mencatat modem ONU fisik di rumah pelanggan beserta panjang kabel drop core dari ODP terdekat.

### C. Keuangan & Tagihan (Billing Core)
1. **`packages`**:
   * **Deskripsi**: Daftar paket internet ISP (kecepatan dalam Mbps, harga, tarif pajak PPN 11%, profil PPPoE MikroTik).
2. **`customers`**:
   * **Deskripsi**: Data pelanggan terdaftar (data diri, koordinat GPS, detail akun PPPoE, saldo dompet, status aktif/terisolir).
3. **`invoices`**:
   * **Deskripsi**: Tagihan bulanan pelanggan. Status pembayaran: `unpaid` (belum bayar), `paid` (lunas). Terintegrasi dengan potongan diskon / kompensasi gangguan.
4. **`payments`**:
   * **Deskripsi**: Riwayat detail transaksi pembayaran invoice. Mencatat komisi kolektor dan status setoran uang kas (*remittance*) dari lapangan ke kasir admin.
5. **`transactions`**:
   * **Deskripsi**: Buku besar keuangan (*ledger*) yang melacak seluruh aliran kas masuk (pemasukan/income) dan kas keluar (pengeluaran/expense).

---

## 🔗 3. Jenis Relasi & Kardinalitas (Relationship & Cardinality)

1. **`routers` ke `customers` (One-to-Many / $1:N$)**:
   * Satu router MikroTik dapat menampung banyak pelanggan, tetapi satu akun pelanggan hanya terdaftar di satu router MikroTik tertentu.
2. **`packages` ke `customers` (One-to-Many / $1:N$)**:
   * Satu paket layanan internet (misal: "Family 20 Mbps") dapat digunakan oleh banyak pelanggan, namun satu pelanggan hanya dapat memilih satu paket utama dalam satu waktu.
3. **`customers` ke `invoices` (One-to-Many / $1:N$)**:
   * Satu pelanggan akan menerima banyak invoice tagihan seiring berjalannya waktu (setiap bulan), tetapi satu invoice hanya ditujukan untuk satu pelanggan spesifik.
4. **`invoices` ke `payments` (One-to-Many / $1:N$)**:
   * Satu tagihan invoice dapat memiliki satu atau lebih riwayat pembayaran (jika dicicil atau bayar parsial), namun satu record pembayaran hanya merujuk pada satu invoice.
5. **`odps` ke `cable_routes` (One-to-Many / $1:N$)**:
   * Satu kotak ODP dapat membagi kabel drop core ke banyak pelanggan, namun satu tarikan kabel pelanggan hanya bersumber dari satu kotak ODP.
6. **`technicians` ke `installation_jobs` (One-to-Many / $1:N$)**:
   * Satu teknisi dapat ditugaskan untuk menyelesaikan banyak pekerjaan pemasangan baru, tetapi satu penugasan instalasi hanya dikerjakan oleh teknisi yang ditunjuk.

---

## 🛡️ 4. Integritas Data & Keamanan Database (SQLite Specific)

* **Foreign Keys Enforcement (`PRAGMA foreign_keys = ON;`)**:
  Menjamin konsistensi referensial yang sangat ketat. Pelanggan tidak bisa dihapus jika masih memiliki tagihan aktif yang belum diselesaikan (menggunakan `ON DELETE RESTRICT` atau `ON DELETE CASCADE` untuk membersihkan relasi terkait secara bersih).
* **Write-Ahead Logging (`PRAGMA journal_mode = WAL;`)**:
  Meningkatkan konkurensi database SQLite sehingga mendukung operasi baca dan tulis secara bersamaan tanpa menyebabkan masalah database terkunci (*database locked* / `SQLITE_BUSY`).
* **Triggers Otomatis**:
  Menyediakan otomatisasi audit log, misalnya memicu pembaruan kolom `updated_at` secara instan menggunakan format Waktu Indonesia Barat (`+7 hours`) setiap kali baris pada tabel `customers`, `invoices`, atau `technicians` diubah.
* **Essential Indexes**:
  Dibuat pada kolom pencarian intensif (`customers.status`, `invoices.status`, `payments.invoice_id`) untuk mempercepat query pencarian data penagihan dari puluhan ribu data.

---

## 💡 5. SQLite vs SQL Standar (MySQL/PostgreSQL) - Panduan Jawaban untuk Dosen

Bila dosen di kampus Anda bertanya: *"Kenapa pakai SQLite, bukan MySQL?"* atau *"Apakah SQLite ini SQL asli?"*, berikut adalah poin-poin jawaban yang sangat kuat secara akademis:

### 1. SQLite ADALAH SQL Asli (ANSI-SQL Compliant)
SQLite sepenuhnya merupakan **Relational Database Management System (RDBMS)** yang mengimplementasikan standar **ANSI-SQL**. Semua perintah dasar SQL seperti `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `JOIN`, `GROUP BY`, `FOREIGN KEY`, `INDEX`, hingga `TRANSACTION` berjalan **100% sama** dengan MySQL, PostgreSQL, maupun Oracle.

### 2. Perbandingan Teoretis di Kampus
| Fitur Relasional | RDBMS Server (MySQL / PostgreSQL / Oracle) | SQLite (MediaTech Digital) |
| :--- | :--- | :--- |
| **Model Relasi** | Relasional (Tabel, Kolom, Baris) | Relasional (Tabel, Kolom, Baris) |
| **Integritas Data** | Primary Key, Foreign Key, Unique, Check | Primary Key, Foreign Key, Unique, Check |
| **Dukungan Transaksi** | Transaksi ACID (Atomicity, Consistency, Isolation, Durability) | Transaksi ACID (Atomicity, Consistency, Isolation, Durability) |
| **Format Bahasa** | SQL Standar (Structured Query Language) | SQL Standar (Structured Query Language) |
| **Arsitektur** | Server-Client (Memerlukan daemon port aktif) | Serverless (Single File `.sqlite` / Portable) |

### 3. Alasan Memilih SQLite untuk Kasus ISP Ini (Alasan Praktis & Akademis)
* **Zero Configuration (Serverless)**: Tidak perlu menginstal database server terpisah di PC/Server lokal. Hal ini membuat aplikasi bersifat portabel (bisa dipindahkan dengan menyalin satu file database `database.sqlite` saja). Ini sangat ramah untuk deployment di server kecil ISP lokal (misal menggunakan Raspberry Pi atau PC bekas sebagai Server Lokal di lapangan).
* **Performa Tinggi untuk Operasi Lokal**: Karena database disimpan dalam satu file lokal, tidak ada *overhead* atau latensi jaringan antar-aplikasi Node.js dan database server eksternal. Pembacaan data tagihan dan status modem menjadi sangat cepat.
* **Integritas Tetap Terjamin Ketat**: Dengan mengaktifkan `PRAGMA foreign_keys = ON;`, SQLite bekerja dengan ketat mencegah anomali data (seperti adanya invoice tanpa ID customer) sama seperti MySQL.

