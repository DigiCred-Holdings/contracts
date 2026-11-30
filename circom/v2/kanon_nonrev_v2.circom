pragma circom 2.1.6;

include "../node_modules/circomlib/circuits/poseidon.circom";
include "../node_modules/circomlib/circuits/bitify.circom";
include "../node_modules/circomlib/circuits/comparators.circom";

template MerkleRoot(depth) {
    signal input leaf;
    signal input pathElements[depth];
    signal input index;
    signal output root;
    var NODE_TAG = 2;
    component bits = Num2Bits(depth);
    bits.in <== index;
    signal cur[depth + 1];
    signal left[depth];
    signal right[depth];
    component h[depth];
    cur[0] <== leaf;
    for (var i = 0; i < depth; i++) {
        left[i] <== cur[i] + bits.out[i] * (pathElements[i] - cur[i]);
        right[i] <== pathElements[i] + bits.out[i] * (cur[i] - pathElements[i]);
        h[i] = Poseidon(3);
        h[i].inputs[0] <== NODE_TAG;
        h[i].inputs[1] <== left[i];
        h[i].inputs[2] <== right[i];
        cur[i + 1] <== h[i].out;
    }
    root <== cur[depth];
}

template Select(n) {
    signal input arr[n];
    signal input index;
    signal output out;
    component eq[n];
    signal acc[n + 1];
    signal hits[n + 1];
    acc[0] <== 0;
    hits[0] <== 0;
    for (var j = 0; j < n; j++) {
        eq[j] = IsEqual();
        eq[j].in[0] <== index;
        eq[j].in[1] <== j;
        acc[j + 1] <== acc[j] + eq[j].out * arr[j];
        hits[j + 1] <== hits[j] + eq[j].out;
    }
    hits[n] === 1;
    out <== acc[n];
}

// op 0 = none, 1 = attr >= thr, 2 = attr <= thr. Values are i32 + 2^31, so 32 bit unsigned.
template Predicate(nAttr) {
    signal input attrs[nAttr];
    signal input index;
    signal input op;
    signal input thr;
    component sel = Select(nAttr);
    for (var i = 0; i < nAttr; i++) sel.arr[i] <== attrs[i];
    sel.index <== index;
    component isNone = IsZero();
    isNone.in <== op;
    signal active <== 1 - isNone.out;
    signal isLe <== op - active;
    isLe * (isLe - 1) === 0;
    signal x <== sel.out * active;
    signal t <== thr * active;
    component xr = Num2Bits(32);
    xr.in <== x;
    component tr = Num2Bits(32);
    tr.in <== t;
    component lt = LessThan(32);
    lt.in[0] <== x;
    lt.in[1] <== t;
    component gt = LessThan(32);
    gt.in[0] <== t;
    gt.in[1] <== x;
    // GE fails iff x < t. LE fails iff x > t.
    signal geFail <== (active - isLe) * lt.out;
    signal leFail <== isLe * gt.out;
    geFail + leFail === 0;
}

template KanonNonRevocationV2(depth, nAttr, nPred) {
    signal input root;
    signal input credDefFelt;
    signal input nonce;
    signal input revealDigest;
    signal input presentationTag;
    signal input tagSalt;

    signal input lsLo;
    signal input lsHi;
    signal input blind;
    signal input attrs[nAttr];
    signal input revealMask[nAttr];
    signal input predIndex[nPred];
    signal input predOp[nPred];
    signal input predThr[nPred];
    signal input leafIndex;
    signal input pathElements[depth];

    var LEAF_TAG = 1;
    var HOLDER_TAG = 3;
    var PTAG_TAG = 4;
    var REVEAL_TAG = 5;

    component loBits = Num2Bits(128);
    loBits.in <== lsLo;
    component hiBits = Num2Bits(128);
    hiBits.in <== lsHi;

    component hc = Poseidon(4);
    hc.inputs[0] <== HOLDER_TAG;
    hc.inputs[1] <== lsLo;
    hc.inputs[2] <== lsHi;
    hc.inputs[3] <== blind;

    component ah = Poseidon(nAttr);
    for (var i = 0; i < nAttr; i++) ah.inputs[i] <== attrs[i];

    component lh = Poseidon(4);
    lh.inputs[0] <== LEAF_TAG;
    lh.inputs[1] <== credDefFelt;
    lh.inputs[2] <== ah.out;
    lh.inputs[3] <== hc.out;

    component mr = MerkleRoot(depth);
    mr.leaf <== lh.out;
    mr.index <== leafIndex;
    for (var i = 0; i < depth; i++) mr.pathElements[i] <== pathElements[i];
    mr.root === root;

    signal masked[nAttr];
    component maskNum = Bits2Num(nAttr);
    for (var i = 0; i < nAttr; i++) {
        revealMask[i] * (revealMask[i] - 1) === 0;
        masked[i] <== revealMask[i] * attrs[i];
        maskNum.in[i] <== revealMask[i];
    }
    component mh = Poseidon(nAttr);
    for (var i = 0; i < nAttr; i++) mh.inputs[i] <== masked[i];

    component preds[nPred];
    component ph = Poseidon(3 * nPred);
    for (var k = 0; k < nPred; k++) {
        preds[k] = Predicate(nAttr);
        for (var i = 0; i < nAttr; i++) preds[k].attrs[i] <== attrs[i];
        preds[k].index <== predIndex[k];
        preds[k].op <== predOp[k];
        preds[k].thr <== predThr[k];
        ph.inputs[3 * k] <== predIndex[k];
        ph.inputs[3 * k + 1] <== predOp[k];
        ph.inputs[3 * k + 2] <== predThr[k];
    }

    component rd = Poseidon(4);
    rd.inputs[0] <== REVEAL_TAG;
    rd.inputs[1] <== maskNum.out;
    rd.inputs[2] <== mh.out;
    rd.inputs[3] <== ph.out;
    rd.out === revealDigest;

    component pt = Poseidon(5);
    pt.inputs[0] <== PTAG_TAG;
    pt.inputs[1] <== lsLo;
    pt.inputs[2] <== lsHi;
    pt.inputs[3] <== nonce;
    pt.inputs[4] <== tagSalt;
    pt.out === presentationTag;
}

component main {public [root, credDefFelt, nonce, revealDigest, presentationTag, tagSalt]} = KanonNonRevocationV2(24, 16, 2);
