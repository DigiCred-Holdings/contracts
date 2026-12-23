// SPDX-License-Identifier: GPL-3.0
/*
    Copyright 2021 0KIMS association.

    This file is generated with [snarkJS](https://github.com/iden3/snarkjs).

    snarkJS is a free software: you can redistribute it and/or modify it
    under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    snarkJS is distributed in the hope that it will be useful, but WITHOUT
    ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
    or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public
    License for more details.

    You should have received a copy of the GNU General Public License
    along with snarkJS. If not, see <https://www.gnu.org/licenses/>.
*/

pragma solidity 0.8.24;

import {IKanonNrVerifier} from "../interfaces/IKanonNrVerifier.sol";

/* solhint-disable */

contract KanonNrVerifierV2 is IKanonNrVerifier {
    bytes32 public constant override VKEY_HASH = 0xa84663dd6f791fdc076c1266bc529f7d22bef416e1db79d925c354d2f5f427f9;
    bool public constant override IS_DEV = true;

    // Scalar field size
    uint256 constant r    = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    // Base field size
    uint256 constant q   = 21888242871839275222246405745257275088696311157297823662689037894645226208583;

    // Verification Key data
    uint256 constant alphax  = 5067775049314318139327883567724826048399645487424528012009908795619873936170;
    uint256 constant alphay  = 2955050438502376465251563449688607241319815845885281856706619006110211683573;
    uint256 constant betax1  = 19368727605907221290738735100218371727702343884840758218019998504003876764158;
    uint256 constant betax2  = 12205633182564490188566055437938659676307212450839376824686992699146523206473;
    uint256 constant betay1  = 17385855065014501383692348343898452520605317523758581536503240601134184706110;
    uint256 constant betay2  = 11444091805136969828496225674886202426651895576270566293345362558898839138223;
    uint256 constant gammax1 = 11559732032986387107991004021392285783925812861821192530917403151452391805634;
    uint256 constant gammax2 = 10857046999023057135944570762232829481370756359578518086990519993285655852781;
    uint256 constant gammay1 = 4082367875863433681332203403145435568316851327593401208105741076214120093531;
    uint256 constant gammay2 = 8495653923123431417604973247489272438418190587263600148770280649306958101930;
    uint256 constant deltax1 = 7226703441652843640834657540162082254535648032625031873817470650194229459625;
    uint256 constant deltax2 = 2613189943481139949208745733929062355677650128538041043394588743603296498382;
    uint256 constant deltay1 = 1957252799275208200972251254556400886257101498601510725724073204599073208375;
    uint256 constant deltay2 = 18990137505975188476785390366221142010781444545499041603058931500810834881189;

    
    uint256 constant IC0x = 18274538175587265797995956237117107145555805167606338330705169630831628865672;
    uint256 constant IC0y = 12612771034776576352003984829984508756140423324370790993513620542246460533671;
    
    uint256 constant IC1x = 5166839260236570495733333977578519840787553202697916910610080527420461401719;
    uint256 constant IC1y = 21659478588964323099770937322364512432781077251225310390045865864022734948183;
    
    uint256 constant IC2x = 11275148783450496423405325100469527785157123965763081049575702592017649450166;
    uint256 constant IC2y = 17735201282619825273619017334160496465152357813126229608296218090940058095221;
    
    uint256 constant IC3x = 19315085380253539412376762087782018798748192263346403750374970248184270719270;
    uint256 constant IC3y = 18575220331246755229320669232569907844745396120121092068522039259234891660505;
    
    uint256 constant IC4x = 314776087001115940831195904652957362351544524962317254042399789379325749796;
    uint256 constant IC4y = 12237699151928163178859728347194775569355124051351051619841011269559150653398;
    
    uint256 constant IC5x = 16226617709746940708992207018586582414206114891729873934016474662052719690364;
    uint256 constant IC5y = 18416049845985746369600866922802242972268840904045541941971372568745087541147;
    
    uint256 constant IC6x = 5937084133052761498469927379634185499211859228440347964082131496737773889979;
    uint256 constant IC6y = 5310423257465007006743364620249754329849153748118925141874021470391331485670;
    
    uint256 constant IC7x = 14885240817730028084994623951897509460601144595713313017911943718255919424271;
    uint256 constant IC7y = 13622079743420016111603719252393262507623466083201686901964055319732410506264;
    
 
    // Memory data
    uint16 constant pVk = 0;
    uint16 constant pPairing = 128;

    uint16 constant pLastMem = 896;

    function verifyProof(uint[2] calldata _pA, uint[2][2] calldata _pB, uint[2] calldata _pC, uint[7] calldata _pubSignals) public view override returns (bool) {
        assembly {
            function checkField(v) {
                if iszero(lt(v, r)) {
                    mstore(0, 0)
                    return(0, 0x20)
                }
            }
            
            // G1 function to multiply a G1 value(x,y) to value in an address
            function g1_mulAccC(pR, x, y, s) {
                let success
                let mIn := mload(0x40)
                mstore(mIn, x)
                mstore(add(mIn, 32), y)
                mstore(add(mIn, 64), s)

                success := staticcall(sub(gas(), 2000), 7, mIn, 96, mIn, 64)

                if iszero(success) {
                    mstore(0, 0)
                    return(0, 0x20)
                }

                mstore(add(mIn, 64), mload(pR))
                mstore(add(mIn, 96), mload(add(pR, 32)))

                success := staticcall(sub(gas(), 2000), 6, mIn, 128, pR, 64)

                if iszero(success) {
                    mstore(0, 0)
                    return(0, 0x20)
                }
            }

            function checkPairing(pA, pB, pC, pubSignals, pMem) -> isOk {
                let _pPairing := add(pMem, pPairing)
                let _pVk := add(pMem, pVk)

                mstore(_pVk, IC0x)
                mstore(add(_pVk, 32), IC0y)

                // Compute the linear combination vk_x
                
                g1_mulAccC(_pVk, IC1x, IC1y, calldataload(add(pubSignals, 0)))
                
                g1_mulAccC(_pVk, IC2x, IC2y, calldataload(add(pubSignals, 32)))
                
                g1_mulAccC(_pVk, IC3x, IC3y, calldataload(add(pubSignals, 64)))
                
                g1_mulAccC(_pVk, IC4x, IC4y, calldataload(add(pubSignals, 96)))
                
                g1_mulAccC(_pVk, IC5x, IC5y, calldataload(add(pubSignals, 128)))
                
                g1_mulAccC(_pVk, IC6x, IC6y, calldataload(add(pubSignals, 160)))
                
                g1_mulAccC(_pVk, IC7x, IC7y, calldataload(add(pubSignals, 192)))
                

                // -A
                mstore(_pPairing, calldataload(pA))
                mstore(add(_pPairing, 32), mod(sub(q, calldataload(add(pA, 32))), q))

                // B
                mstore(add(_pPairing, 64), calldataload(pB))
                mstore(add(_pPairing, 96), calldataload(add(pB, 32)))
                mstore(add(_pPairing, 128), calldataload(add(pB, 64)))
                mstore(add(_pPairing, 160), calldataload(add(pB, 96)))

                // alpha1
                mstore(add(_pPairing, 192), alphax)
                mstore(add(_pPairing, 224), alphay)

                // beta2
                mstore(add(_pPairing, 256), betax1)
                mstore(add(_pPairing, 288), betax2)
                mstore(add(_pPairing, 320), betay1)
                mstore(add(_pPairing, 352), betay2)

                // vk_x
                mstore(add(_pPairing, 384), mload(add(pMem, pVk)))
                mstore(add(_pPairing, 416), mload(add(pMem, add(pVk, 32))))


                // gamma2
                mstore(add(_pPairing, 448), gammax1)
                mstore(add(_pPairing, 480), gammax2)
                mstore(add(_pPairing, 512), gammay1)
                mstore(add(_pPairing, 544), gammay2)

                // C
                mstore(add(_pPairing, 576), calldataload(pC))
                mstore(add(_pPairing, 608), calldataload(add(pC, 32)))

                // delta2
                mstore(add(_pPairing, 640), deltax1)
                mstore(add(_pPairing, 672), deltax2)
                mstore(add(_pPairing, 704), deltay1)
                mstore(add(_pPairing, 736), deltay2)


                let success := staticcall(sub(gas(), 2000), 8, _pPairing, 768, _pPairing, 0x20)

                isOk := and(success, mload(_pPairing))
            }

            let pMem := mload(0x40)
            mstore(0x40, add(pMem, pLastMem))

            // Validate that all evaluations ∈ F
            
            checkField(calldataload(add(_pubSignals, 0)))
            
            checkField(calldataload(add(_pubSignals, 32)))
            
            checkField(calldataload(add(_pubSignals, 64)))
            
            checkField(calldataload(add(_pubSignals, 96)))
            
            checkField(calldataload(add(_pubSignals, 128)))
            
            checkField(calldataload(add(_pubSignals, 160)))
            
            checkField(calldataload(add(_pubSignals, 192)))
            

            // Validate all evaluations
            let isValid := checkPairing(_pA, _pB, _pC, _pubSignals, pMem)

            mstore(0, isValid)
             return(0, 0x20)
         }
     }
 }
