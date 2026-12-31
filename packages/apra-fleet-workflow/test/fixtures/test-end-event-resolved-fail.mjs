// Resolves (does not throw) with an explicit failed outcome, like a sprint
// whose Final Review verdict is FAIL.
export async function main() {
    return { status: 'failed', verdict: 'FAIL', notes: 'open work left' };
}
