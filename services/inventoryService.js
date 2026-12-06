const dbService = require('./dbService');

class InventoryService {

    // KATEGORI
    async getCategories() {
        return await dbService.dbAll('SELECT * FROM inventory_categories ORDER BY type, name ASC');
    }

    async getCategoryById(id) {
        return await dbService.dbGet('SELECT * FROM inventory_categories WHERE id = ?', [id]);
    }

    // STATS & DASHBOARD
    async getDashboardStats() {
        try {
            const totalValue = await dbService.dbGet('SELECT SUM(price * CASE WHEN stock_quantity > 0 THEN stock_quantity ELSE 1 END) as total FROM inventory_items');
            
            const counts = await dbService.dbGet(`
                SELECT 
                    SUM(CASE WHEN c.type = 'unique' THEN 1 ELSE 0 END) as unique_items,
                    SUM(CASE WHEN c.type = 'bulk' THEN 1 ELSE 0 END) as bulk_items,
                    SUM(CASE WHEN status = 'deployed' THEN 1 ELSE 0 END) as deployed_items,
                    SUM(CASE WHEN status = 'maintenance' THEN 1 ELSE 0 END) as maintenance_items
                FROM inventory_items i
                JOIN inventory_categories c ON i.category_id = c.id
            `);

            return {
                total_value: totalValue?.total || 0,
                unique_items: counts?.unique_items || 0,
                bulk_items: counts?.bulk_items || 0,
                deployed_items: counts?.deployed_items || 0,
                maintenance_items: counts?.maintenance_items || 0
            };
        } catch (err) {
            if (err.message && (err.message.includes('no such column') || err.message.includes('SQLITE_ERROR'))) {
                console.log('⚠️ Detect missing columns in inventory_items. Checking and healing schema...');
                try {
                    const expectedColumns = [
                        { name: 'category_id', type: 'INTEGER NOT NULL DEFAULT 1' },
                        { name: 'name', type: 'TEXT NOT NULL DEFAULT ""' },
                        { name: 'brand', type: 'TEXT' },
                        { name: 'model', type: 'TEXT' },
                        { name: 'price', type: 'DECIMAL(15,2) DEFAULT 0' },
                        { name: 'stock_quantity', type: 'DECIMAL(10,2) DEFAULT 0' },
                        { name: 'unit', type: 'TEXT' },
                        { name: 'serial_number', type: 'TEXT' },
                        { name: 'mac_address', type: 'TEXT' },
                        { name: 'status', type: 'TEXT DEFAULT "available"' },
                        { name: 'current_holder_type', type: 'TEXT DEFAULT "warehouse"' },
                        { name: 'current_holder_id', type: 'INTEGER' },
                        { name: 'purchase_date', type: 'DATE' },
                        { name: 'warranty_expiry_date', type: 'DATE' },
                        { name: 'vendor', type: 'TEXT' },
                        { name: 'notes', type: 'TEXT' },
                        { name: 'created_at', type: 'DATETIME DEFAULT (datetime("now", "+7 hours"))' },
                        { name: 'updated_at', type: 'DATETIME DEFAULT (datetime("now", "+7 hours"))' }
                    ];

                    const db = dbService.getDb();
                    const existingColumns = await new Promise((resolve, reject) => {
                        db.all("PRAGMA table_info(inventory_items)", (infoErr, rows) => {
                            if (infoErr) reject(infoErr);
                            else resolve(rows.map(r => r.name));
                        });
                    });

                    for (const col of expectedColumns) {
                        if (!existingColumns.includes(col.name)) {
                            console.log(`   - Adding missing column "${col.name}" to inventory_items...`);
                            await dbService.dbRun(`ALTER TABLE inventory_items ADD COLUMN ${col.name} ${col.type}`);
                        }
                    }
                    console.log('✅ All missing columns successfully added. Retrying stats...');
                    return await this.getDashboardStats();
                } catch (alterErr) {
                    console.error('❌ Failed to auto-heal missing columns:', alterErr.message);
                    throw err;
                }
            } else {
                throw err;
            }
        }
    }

    // ITEM CRUD
    async getItemsPaginated(params) {
        let whereClause = "WHERE 1=1";
        const queryParams = [];

        if (params.search && params.search !== '') {
            whereClause += " AND (LOWER(i.name) LIKE ? OR LOWER(i.brand) LIKE ? OR LOWER(i.serial_number) LIKE ? OR LOWER(c.name) LIKE ?)";
            const term = `%${params.search.toLowerCase()}%`;
            queryParams.push(term, term, term, term);
        }

        if (params.categoryId) {
            whereClause += " AND i.category_id = ?";
            queryParams.push(params.categoryId);
        }

        if (params.status) {
            whereClause += " AND i.status = ?";
            queryParams.push(params.status);
        }

        if (params.type) {
            whereClause += " AND c.type = ?";
            queryParams.push(params.type);
        }

        // Count total
        const countSql = `
            SELECT COUNT(*) as count 
            FROM inventory_items i
            JOIN inventory_categories c ON i.category_id = c.id
            ${whereClause}
        `;
        const countResult = await dbService.dbGet(countSql, queryParams);
        const totalRecords = countResult.count;

        // Order
        let orderClause = "ORDER BY i.created_at DESC";
        const allowedColumns = ['id', 'name', 'brand', 'c.name', 'status', 'stock_quantity', 'price'];
        if (params.order && params.order.length > 0) {
            const orderColIndex = parseInt(params.order[0].column);
            const orderDir = params.order[0].dir.toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
            if (allowedColumns[orderColIndex]) {
                orderClause = `ORDER BY ${allowedColumns[orderColIndex]} ${orderDir}`;
            }
        }

        const limitClause = params.length > 0 ? `LIMIT ? OFFSET ?` : '';
        if (params.length > 0) {
            queryParams.push(params.length, params.start);
        }

        const sql = `
            SELECT i.*, c.name as category_name, c.type as category_type,
                   CASE 
                     WHEN i.current_holder_type = 'technician' THEN t.name
                     WHEN i.current_holder_type = 'customer' THEN cust.name
                     ELSE NULL 
                   END as holder_name
            FROM inventory_items i
            JOIN inventory_categories c ON i.category_id = c.id
            LEFT JOIN technicians t ON i.current_holder_type = 'technician' AND i.current_holder_id = t.id
            LEFT JOIN customers cust ON i.current_holder_type = 'customer' AND i.current_holder_id = cust.id
            ${whereClause}
            ${orderClause}
            ${limitClause}
        `;

        const data = await dbService.dbAll(sql, queryParams);

        return {
            draw: params.draw,
            recordsTotal: totalRecords,
            recordsFiltered: totalRecords,
            data: data
        };
    }

    async createItem(data, adminId) {
        const sql = `
            INSERT INTO inventory_items (
                category_id, name, brand, model, price, stock_quantity, unit,
                serial_number, mac_address, purchase_date, vendor, notes, status, current_holder_type
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', 'warehouse')
        `;
        const params = [
            data.category_id, data.name, data.brand || null, data.model || null, data.price || 0,
            data.stock_quantity || 0, data.unit || null, data.serial_number || null, data.mac_address || null,
            data.purchase_date || null, data.vendor || null, data.notes || null
        ];

        const result = await dbService.dbRun(sql, params);
        
        // Log initial stock_in
        await this.logMutation(result.lastID, 'stock_in', data.stock_quantity || 1, null, null, 'warehouse', null, 'Initial entry', adminId);

        return result.lastID;
    }

    async updateItem(id, data) {
        const sql = `
            UPDATE inventory_items 
            SET category_id=?, name=?, brand=?, model=?, price=?, unit=?, 
                serial_number=?, mac_address=?, purchase_date=?, vendor=?, notes=?, updated_at=(datetime('now', '+7 hours'))
            WHERE id=?
        `;
        const params = [
            data.category_id, data.name, data.brand, data.model, data.price, data.unit,
            data.serial_number, data.mac_address, data.purchase_date, data.vendor, data.notes, id
        ];
        return await dbService.dbRun(sql, params);
    }

    async deleteItem(id) {
        return await dbService.dbRun('DELETE FROM inventory_items WHERE id = ?', [id]);
    }

    // MUTATIONS
    async logMutation(itemId, type, quantity, prevHolderType, prevHolderId, newHolderType, newHolderId, notes, adminId) {
        const sql = `
            INSERT INTO inventory_mutations (
                item_id, mutation_type, quantity_change, previous_holder_type, previous_holder_id,
                new_holder_type, new_holder_id, notes, performed_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        return await dbService.dbRun(sql, [itemId, type, quantity, prevHolderType, prevHolderId, newHolderType, newHolderId, notes, adminId]);
    }

    async mutateItem(id, mutationData, adminId) {
        const item = await dbService.dbGet('SELECT i.*, c.type as category_type FROM inventory_items i JOIN inventory_categories c ON i.category_id = c.id WHERE i.id = ?', [id]);
        if (!item) throw new Error('Item not found');

        const { mutation_type, quantity, new_holder_type, new_holder_id, status, notes } = mutationData;
        const q = parseFloat(quantity) || 1;

        if (item.category_type === 'bulk') {
            // Bulk items have stock adjustments
            let newStock = item.stock_quantity;
            if (mutation_type === 'stock_in' || mutation_type === 'return') {
                newStock += q;
            } else if (mutation_type === 'stock_out' || mutation_type === 'assign_tech' || mutation_type === 'assign_cust') {
                if (newStock < q) throw new Error('Insufficient stock');
                newStock -= q;
            } else if (mutation_type === 'audit') {
                newStock = q; // Setting absolute stock
            }

            await dbService.dbRun('UPDATE inventory_items SET stock_quantity = ?, updated_at = (datetime("now", "+7 hours")) WHERE id = ?', [newStock, id]);
            await this.logMutation(id, mutation_type, q, null, null, new_holder_type, new_holder_id, notes, adminId);
        } else {
            // Unique items (change status / holder)
            let newStatus = item.status;
            if (status) {
                newStatus = status; // e.g., 'maintenance', 'lost'
            } else {
                if (mutation_type === 'assign_tech' || mutation_type === 'assign_cust') newStatus = 'deployed';
                if (mutation_type === 'return') newStatus = 'available';
            }

            let holderType = new_holder_type;
            let holderId = new_holder_id;
            
            if (mutation_type === 'return') {
                holderType = 'warehouse';
                holderId = null;
            } else if (mutation_type === 'status_change' && !new_holder_type) {
                holderType = item.current_holder_type;
                holderId = item.current_holder_id;
            }

            await dbService.dbRun(
                'UPDATE inventory_items SET status = ?, current_holder_type = ?, current_holder_id = ?, updated_at = (datetime("now", "+7 hours")) WHERE id = ?',
                [newStatus, holderType, holderId, id]
            );

            await this.logMutation(id, mutation_type, 1, item.current_holder_type, item.current_holder_id, holderType, holderId, notes, adminId);
        }
        return true;
    }

}

module.exports = new InventoryService();
