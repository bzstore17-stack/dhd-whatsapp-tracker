const { MongoClient } = require('mongodb');

async function useMongoDBAuthState(mongoUri, dbName = 'dhd_whatsapp', existingDb = null) {
    const { initAuthCreds, BufferJSON, proto } = await import('@whiskeysockets/baileys');

    let db = existingDb;
    if (!db) {
        const client = new MongoClient(mongoUri);
        await client.connect();
        db = client.db(dbName);
    }
    const collection = db.collection('baileys_auth');

    const writeData = async (data, id) => {
        const serialized = JSON.stringify(data, BufferJSON.replacer);
        await collection.updateOne(
            { _id: id },
            { $set: { value: serialized } },
            { upsert: true }
        );
    };

    const readData = async (id) => {
        const doc = await collection.findOne({ _id: id });
        if (!doc || !doc.value) return null;
        return JSON.parse(doc.value, BufferJSON.reviver);
    };

    const removeData = async (id) => {
        await collection.deleteOne({ _id: id });
    };

    const clearAll = async () => {
        await collection.deleteMany({});
    };

    const creds = (await readData('creds')) || initAuthCreds();

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    await Promise.all(
                        ids.map(async (id) => {
                            let value = await readData(`${type}-${id}`);
                            if (type === 'app-state-sync-key' && value) {
                                value = proto.Message.AppStateSyncKeyData.fromObject(value);
                            }
                            data[id] = value;
                        })
                    );
                    return data;
                },
                set: async (data) => {
                    const tasks = [];
                    for (const category of Object.keys(data)) {
                        for (const id of Object.keys(data[category])) {
                            const value = data[category][id];
                            const key = `${category}-${id}`;
                            tasks.push(value ? writeData(value, key) : removeData(key));
                        }
                    }
                    await Promise.all(tasks);
                }
            }
        },
        saveCreds: () => writeData(creds, 'creds'),
        clearAll
    };
}

module.exports = { useMongoDBAuthState };
