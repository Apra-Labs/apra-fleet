export async function main() {
    const err = new Error('stopped');
    err.code = 'CANCELLED';
    throw err;
}
