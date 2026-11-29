-- Migration: Clean and correct batch 2026-11-15 in verified_traffic_signs
BEGIN;

-- 1. Remove 171 false-positive / noise records (street names, slogans, CCTV banners, blurry shots)
DELETE FROM "verified_traffic_signs" WHERE "candidate_id" IN (
    'f0914b44-1328-5d0a-9769-b7bedc60872e',
    'cc828aeb-17e5-59c6-9bda-4635dfee75fd',
    '1370c843-6bf5-55bf-a65c-80a56b831604',
    '721b295b-ac3a-5f17-8f1c-e7c12d70a780',
    '58d9a4d0-138f-5d17-99f2-edd842df0a06',
    'ccea1b8a-4e53-534b-a536-e45c897eac3f',
    'b41e8b1c-c784-5fe4-a1bc-0fbb5cbe7e3d',
    'f4ceaa06-c1d8-5ca3-866d-cc9aeb2e0101',
    '85a42522-e0e9-57ef-8205-fd5c06bec4c8',
    '82215754-7232-58b8-ab7a-ee8fd02ab8d6',
    '739e972e-8605-5fff-8ced-9ca6a58ef619',
    '573519a0-416b-5d6c-8d72-f7847b96f43b',
    '94662fda-e21f-52f0-856b-d5fe8d754d8c',
    'f648b21b-69cc-5444-98c8-8c1756ebd458',
    'b91320e2-33ed-5497-87ac-c372f2bd4315',
    '5e112d0a-677b-52bf-9745-4dd64dc68cf7',
    '8935c1fe-04cd-5989-a8a0-e76a42209405',
    'e0fe9f5f-f5b9-5efc-b908-1c8066a5bb72',
    '41ab60dc-6afa-546c-8eb0-b453a129beb9',
    '224463f7-c464-527d-b798-10f40a077460',
    '77052df0-7f5d-5650-acac-0395ed26ce1a',
    '9e9a15ca-e971-5cc2-85dc-cfc9fb2e2770',
    'bce14950-922c-5cbd-8a56-22463160d306',
    'c9d2ad02-4cec-598a-9293-894c97fcd373',
    'f0a6bcb3-043c-580e-a959-58b8807b2bc3',
    '065d533c-3e7a-5e62-b9a5-9d19c7186226',
    '3921a85a-4678-5422-bd33-ba8b62fd9ce8',
    '005c7e95-6065-5d7d-bc62-433f2b1392e5',
    'd0c3a153-ee38-5dac-89ce-c5c78c9bb005',
    '27985353-56c9-559a-bf0f-9e62d89ce4b0',
    '01950104-8256-57d3-be97-99891d8f9ec7',
    '289bc85b-bc2e-5c84-b78e-74302a9eaa0a',
    '51927254-8344-5576-978f-0e73430f04c4',
    '1de94deb-d640-5763-be0a-7416b124ade0',
    '93027dac-32f9-596d-87b6-24023f7e7eb8',
    'bd2e635b-b18e-5665-a12a-038cad2a49c9',
    '5337940d-1806-5be6-aa21-b23b1494307e',
    '76057277-d948-59c0-af35-f517cdfcf724',
    '65aad7b2-36ba-5239-9c9e-acef8790fc84',
    'a381205c-1e89-535a-9f23-ca7ad6b0d0c3',
    '1e054e77-4fc6-5d50-9582-fdfe58731fa3',
    'd49c78a8-9711-5352-be31-eb38a6d2ced0',
    '96589942-0cf2-5ad3-b478-4d461b976c5d',
    '65b0316d-711d-58cb-89c9-1670fa43cb80',
    'adcbe678-e55b-5695-a698-54a088b830c8',
    '44abf1e3-b251-559c-aa3c-fc8cd0bea0e0',
    '14e25104-6f0a-5e48-a5e1-166a453b3442',
    'abbea27c-2afd-5805-aa23-520628f234b2',
    '78b36879-04b5-5ced-8cb1-33c8b0ca468a',
    '603fbe7e-a57f-51b7-a4a3-022693028143',
    'a0177931-249f-560e-b1cd-cd46f933e91a',
    'a9bda50c-cba0-5a49-8d2a-02a9e5ecd933',
    '00332ab2-68df-546d-b88d-b11f2f09e8a2',
    '9fa36450-90da-5d64-a992-f22db4b5c804',
    '424c129a-5ba7-5beb-ac13-78839f4e0ae4',
    '028dfd8c-c5bc-510d-b0ee-03a17709b095',
    '57071ad3-72c0-5fdc-b538-45b49e4f102b',
    'ec19f65c-526d-5836-8243-6ec7daab2093',
    'a4b7dbb4-2d2a-550b-9fb5-31ee381257b0',
    '8f7526a8-fc41-5607-a59b-454fada952f0',
    'c32e07b6-8ee2-5259-b148-c48d3c168a24',
    '52ff375a-aced-5a41-9c5b-44209457c522',
    '4e1ffe0b-4d0c-5c5c-aa6e-40d9562ffc85',
    '7cd1c0a3-84c5-5577-8510-688632c47bfe',
    'ee9bad0f-80a6-51b3-95f3-97f2dd91326e',
    '10ac9341-dbb0-53bd-ace0-be76b6737aa7',
    'edfe0aaa-c717-568a-af0b-200f1d461a28',
    'd6e65557-029d-58de-8dae-ece229f02b9b',
    '86c7fb7a-a867-5f6e-a48f-93711f9c6617',
    '1e231dd7-f29d-5938-95cf-a2841d499d60',
    '56be103a-d2d6-5276-a7fa-e34c66b0d7f2',
    '83ee2397-1367-5d06-be13-f41e4e5caf36',
    '4b6493d4-0b2b-5fc6-8124-5362f5b793bf',
    '1e5d9395-3e41-5b03-a960-d24132e36b3d',
    '517ea5c6-06c2-5fcf-95db-791fc4f13034',
    '20b53636-9c7e-5495-b83d-2a3d59b82b02',
    '105e7677-b61d-5182-85ae-ac8f115ad6cf',
    '433637d0-d83a-5fb2-a8df-944b7172dddd',
    '65ff8a39-361e-5e2c-b164-3c48e62b1dcf',
    'e8197e3f-bd54-577e-a78c-522c620015fe',
    'c6a6f9bd-112c-5404-8db2-08cc4c2568ab',
    '37149189-9f74-5c41-807c-fb6cc17ec3e7',
    '7f5409aa-993c-5079-8444-e0425cf1b1c5',
    '476aa150-3c42-5d87-87cb-aa620aa24225',
    'ab210909-66a4-5849-b9b6-dca3fdb66b51',
    'de69bf6d-ef2d-5917-a564-5334ddf13b6f',
    'a6b48586-56c5-5260-94c3-b68143eb654b',
    'e38d32cb-b028-577f-9f5f-51d991ef5b93',
    '535b0c53-7d44-5208-935e-5f18a25a3501',
    'ea54e6b2-cea1-58a7-8fec-4815a4c8e136',
    '95e2ad00-99f5-5bd1-8598-355db171b099',
    '1daedd7a-2a00-5624-94c2-ba67b4ac4eae',
    '3eab4863-8172-52c0-8ede-49003b29e579',
    '151754a5-e7eb-5f04-9e28-abcf9732a15c',
    '82f65d09-00eb-5ca6-a9a4-bb16d8ef94a4',
    '80afa7f3-28b2-5cae-b775-1155f80b993c',
    '3e0a29a7-3e8f-53ec-83d1-f16f0261d8d8',
    '5dc7e39b-9782-5a8b-935d-687ffd25910f',
    '3a41a447-ae6a-513c-b205-85e65db628d1',
    'da0f9829-60a0-500f-b852-ff0938b31ad3',
    'a680978d-e5c4-590f-a0db-ce55ce8a586b',
    'f90ddf07-60d7-5e4a-a4b8-66e969d2cb31',
    'fac8036a-9b23-50ac-856b-3c5c7ab20ea7',
    '0339935b-b0c6-51b8-b221-1da0d1d476c5',
    '9e9b76fe-b6b6-56e3-aec9-d1776adf44b8',
    '1617463c-fc01-5c3a-adb4-6aeea1209cf3',
    '02984d27-54d4-564a-a7ec-dc5558c71d53',
    '7eaf40fd-217a-5f4f-b42e-0385ebb5eb21',
    'bb7d24e8-edc7-5f8b-8d2e-f809bcb862b1',
    '0c6f45cb-d843-564d-a8b8-59ade4d95375',
    'a8d437c5-cada-5fcc-bf13-ec8041b271e1',
    '7f612279-ac57-58ba-bdb2-0db2596f110f',
    '06846333-61f0-5597-9fdf-b8bf31de68f1',
    '4e429825-fd68-5677-a7a9-80db05e2339a',
    'db9146f5-51e0-59fc-9a50-8fcc6f1e9d89',
    '8d1c401c-3c2d-5e92-92a6-7fa54cd39ae3',
    'f7f48dc2-1325-53da-952e-096ecc7ef375',
    '10a90ebe-fb1a-5618-93e6-a25682021a5f',
    '3170f4ac-2103-51ee-97d4-d161dd9f4b11',
    'd7d73a13-ff7a-53eb-a9be-9f592526efc7',
    '0ff6dcb5-2a33-5f22-b2b1-93ccc237d65a',
    'c80f7223-0099-5ced-8f4d-cce51767e3ce',
    '6a11ede2-130c-55e8-a338-12064d65b911',
    'b71e95ab-2b81-583e-812c-18b98f8c47fb',
    '32dede36-ee66-593c-a85c-f774b6c280fa',
    'ea176ba9-4ec7-5964-bb73-e97a72c9056b',
    '830a51aa-5ca8-5d21-84c2-ecfbcaa27abb',
    '39325c17-fe33-520c-9dcf-a4b417802da7',
    'b707c8d9-08fa-5267-8149-7d20ce4641c0',
    'b88e3872-10c7-5166-901e-3b682912781c',
    'a9cedb34-82e0-5458-adcf-04148fed13f2',
    'a6a05047-3066-5810-a75d-d37274a1511a',
    '86f8ff9b-d8be-5766-a327-b47581101501',
    'c42a196c-844a-5c75-bc63-ea3d18dd47f3',
    '460c25a5-e09f-52ce-9b9a-7a4006dc5e5a',
    'c9e9a665-90eb-591d-b60e-0e5cbbcbed46',
    'a14d46e8-34e5-54c0-9abb-93529f6d7e80',
    '68d595c4-d473-5649-b634-173531c7e879',
    '1f7277ba-a98b-550b-8687-1961c48ba655',
    '55e4a940-7673-5dae-a21e-47a96f218d9e',
    '8551b739-4baf-5a64-8872-fe6aa70daf9f',
    'dfdb1eeb-ba00-5133-b2bc-1143fb471a52',
    '366866f3-b6b9-53ac-9597-2bf11d82551b',
    '0526b83a-a905-5d9d-936f-b74ac6c8e44d',
    'cf8d5a21-4684-5cab-b33d-323ff2649fa0',
    '3bc337b5-92a9-5079-b5ba-ae1559582b66',
    'e9cbf0ae-8ff9-5740-89fe-c59e785aba2e',
    '7460f8aa-4a6a-5fe6-9f1b-5499acdf1d5d',
    'a990d6a1-53ef-5f68-a791-c3352f592725',
    'efa9dd89-8947-5f89-a749-814fc26ad31b',
    'e17d6ce5-c6ec-5697-87c5-3c226f08dc10',
    '8cad9670-104c-5cfb-a9bd-d5aa89108cdd',
    'bcd08387-c4ad-5359-974e-8c3e34b199f1',
    'c4109c9c-c23d-562c-a7fa-b7913e70d764',
    '96fd3a4b-85a7-57b2-9c0b-72d475e2d1bc',
    'e3568a26-737d-577b-816a-3119b214cc38',
    '139b0d67-ff80-5168-88fe-cc0117cc52f5',
    '05a0f209-5ead-5ce3-ab10-4fd13dab04c9',
    '510014ba-00cc-5933-bb9a-c13f45734d31',
    'ce443d21-ea5d-5cd6-93b7-f126530ab5a7',
    'e9f05069-16a1-5acb-949d-43558f021221',
    '9f0773c7-2e21-525e-aaf6-eb099b7fed52',
    '1f4be299-138a-5e33-ae6b-acf15a11d577',
    '764e5a63-254a-5fed-89c8-d459b9fdec85',
    '6eacc833-aff0-5dee-868f-a367edbda331',
    '3c08d2a8-837f-530b-9579-e683654a566a',
    'cbfb8cd4-022c-5a06-95f4-0214121206aa',
    '78805c5e-fde6-5411-b404-6f7b166cf08b',
    'e6a31ab1-7dba-515c-86a7-8474df948423',
    'a2805ee9-a4e9-5ad8-b2b0-f3ba7a0e739d',
    '6abe162a-ad7b-584d-b3dd-5f1e8feffd19'
);

-- 2. Re-assign 186 mislabeled candidates to their true traffic sign types
-- Re-assign 2 candidates to I.407a
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'I.407a' LIMIT 1)
WHERE "candidate_id" IN (
    '086a70f0-c07d-5f6c-a465-4d54b7936e55',
    '2bf8fd31-ae54-5e93-a385-31c6e4e68a7f'
);

-- Re-assign 2 candidates to I.423a
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'I.423a' LIMIT 1)
WHERE "candidate_id" IN (
    '1e22c83b-1a54-5595-b8ba-95a2fcc92857',
    'c8a55dd3-4ad3-5aa5-86bb-d18af725b6e0'
);

-- Re-assign 1 candidates to I.425
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'I.425' LIMIT 1)
WHERE "candidate_id" IN (
    'bff71aa2-9c76-5d6c-9329-4177bdd57b0c'
);

-- Re-assign 1 candidates to I.445g
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'I.445g' LIMIT 1)
WHERE "candidate_id" IN (
    '72c7b551-09a9-5046-b01d-1a52dc50491d'
);

-- Re-assign 17 candidates to P.102
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.102' LIMIT 1)
WHERE "candidate_id" IN (
    'cd9330e9-fcdd-5ffd-8b07-444fd951d688',
    'b9dbbcd1-2ac0-5e3b-9ab5-115f337b86a2',
    '70223d7f-e8cc-5327-8707-7a0c8cec284f',
    '7a747ab6-d004-5dc5-a435-f3ddb291d29d',
    'f19dd75f-d5a1-56fd-ac68-add3a6154c19',
    '52aac3a9-05ea-5acf-a642-dae33cfeedaf',
    '0a8ed143-5975-545e-a39e-115bf8b27aa3',
    '7cacdfea-b348-5fa2-bb85-3a1bdffcc87d',
    '513e0781-6679-51bb-8961-c004ef75b179',
    'cff33f3c-1d83-59b4-b9a4-197be7f2a2bf',
    '99cecd16-35b0-5444-8f8a-434d1a829bf0',
    'c4947a62-8853-52ec-8235-8e41346e9934',
    'ff9cafa7-a9ed-508e-ad28-ecdd288a85fc',
    '2b47b8c4-1386-5c94-8fe1-3a2eb462f7d0',
    '510c9c2d-e793-5915-aaba-ed41e7c22330',
    '279e137f-e5a4-5331-b824-ecaa8830cbde',
    'e8f5467d-1a39-567f-a071-83d0eea3dc4a'
);

-- Re-assign 2 candidates to P.103a
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.103a' LIMIT 1)
WHERE "candidate_id" IN (
    'cc055f5a-3d7c-5c78-acb1-2174c2e81d5b',
    '8a253c4e-8f87-506a-880a-0d5c39587abb'
);

-- Re-assign 1 candidates to P.103b
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.103b' LIMIT 1)
WHERE "candidate_id" IN (
    '12205f40-2e48-559b-a57b-8246df475291'
);

-- Re-assign 11 candidates to P.104
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.104' LIMIT 1)
WHERE "candidate_id" IN (
    '173ab069-1f56-5cfb-8d24-38cea7d60dd2',
    'd387b7b2-a3ed-58c8-b7ef-65b59c9b705f',
    'bfe532b9-44cb-5167-a7b6-13318993ae60',
    '4d3780ff-1faa-5324-949f-f6c48dd30e62',
    '82daf6e2-b484-5c8c-b823-1ad3c6d39fef',
    '1febab9d-667a-5a1f-b190-e92481fd2d4b',
    'd3e93fc1-8510-5263-bc89-f501d70e2782',
    'de00fcc8-7d33-5f04-bfc1-a44c318ca0a3',
    'd923149c-a34d-5610-a52e-a9d7eecd4ec0',
    'a06f7798-ec04-54db-94b1-39599a6c7fd5',
    'dbe816d7-1c12-5765-8d29-d87001811e37'
);

-- Re-assign 9 candidates to P.105
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.105' LIMIT 1)
WHERE "candidate_id" IN (
    'cc560e76-3e7a-5453-80b5-7a4bb999173e',
    'b7e0c6d0-884e-509f-a3cf-dc95b9cda37a',
    'a4212944-8f5d-5b89-91cc-e23c34643442',
    '218021b4-80a9-53b5-a861-287c5d447721',
    'b57cd667-6aac-5cdf-b2d7-61287b7a039e',
    '36d1b3f3-dbd2-596d-b6b0-637433038768',
    'eda63c7e-7e14-5d78-9ac0-c0442b034c72',
    'd68cb811-01ae-5498-a37b-fb79225a96d6',
    '5c8558e9-103b-52d1-889d-7d0292a6ab90'
);

-- Re-assign 9 candidates to P.106a
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.106a' LIMIT 1)
WHERE "candidate_id" IN (
    '09c5955b-9b81-5627-b109-532e24fc0cd4',
    'c51ab41d-c637-5107-a4fe-395afb73a5c6',
    '687db613-a066-5c72-9c1b-1a8c9463789f',
    '268bfa7e-3bfa-58f1-bafe-d14445f38ea6',
    '0691e42d-c6da-5ef2-abad-cd20d2e3a2c7',
    'b87582ea-a58b-55ef-8bdb-dbd3f0c2c651',
    '60d26cdf-76a6-57d7-a069-e673c654e420',
    'dce0e370-3d54-5a32-bdc7-0be2d009de8c',
    '15e635c2-fa85-52dd-bf1f-d7f503d74bce'
);

-- Re-assign 2 candidates to P.106b
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.106b' LIMIT 1)
WHERE "candidate_id" IN (
    'da55e85d-7cbf-54b9-980a-d63fe68f2649',
    '253549d1-6180-5519-96d4-68cb7bfc6231'
);

-- Re-assign 1 candidates to P.107
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.107' LIMIT 1)
WHERE "candidate_id" IN (
    '4971895a-a658-5617-abc8-d86d9daa2a01'
);

-- Re-assign 4 candidates to P.115
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.115' LIMIT 1)
WHERE "candidate_id" IN (
    '05fc2379-8353-5031-896f-5b3d0e03ce65',
    '7abc2404-5fdc-5a89-93d2-0d9c72463be2',
    '5b07ebaa-a18f-524b-ac74-36ad1b8315d9',
    'aa247f5f-ed26-5d70-98a9-e0db440d19b4'
);

-- Re-assign 10 candidates to P.117
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.117' LIMIT 1)
WHERE "candidate_id" IN (
    '227a3b64-2bf1-5584-b4a9-66de2a0fb1a9',
    'd538e8da-9ca2-5dc0-bafd-8abaa90e707f',
    '114db5f5-40c4-577d-8bd2-c62fc8f221fc',
    'c5a6ba04-821f-5bef-93d5-ab755f1fc122',
    '9b8cf570-b16b-5951-9b4e-498141d86b7f',
    '3a890160-5302-5a5d-bbdc-1aab81486afd',
    '538643d8-4304-5f33-b358-578b0153d24b',
    'dafb1a09-8b99-5405-8a58-9f7f766cdd83',
    'c1c201f1-c3df-5135-a091-403cbc3345aa',
    '8f50886f-f958-5e03-bae4-0f27585190e5'
);

-- Re-assign 1 candidates to P.121
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.121' LIMIT 1)
WHERE "candidate_id" IN (
    '6ed4df31-fc5c-5a4f-9104-dc275ad8f55f'
);

-- Re-assign 3 candidates to P.123a
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.123a' LIMIT 1)
WHERE "candidate_id" IN (
    '57b45a59-7c5d-5ee2-8a90-416949ebba2d',
    '7680c8d8-a4af-51ec-9ac1-1d9ebb4a7765',
    '3bf1d993-fd11-50a4-8941-6d82f553db87'
);

-- Re-assign 16 candidates to P.123b
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.123b' LIMIT 1)
WHERE "candidate_id" IN (
    '14d36687-0553-5f50-8851-21975667db7f',
    'e3b2e1d7-5f10-5c89-9651-4aa8f2b60bed',
    '87814d9b-8e42-51b9-9e44-88fd5c1926a2',
    '746087b9-a554-5f70-ba30-065489f65ca7',
    'd4a0f535-fb12-5da3-be72-60d38b92c168',
    '8eca4a09-ee0c-599a-a134-1b844f54de00',
    '93754e9e-9731-5a24-a4c0-9fd9fce99bd5',
    '47e301a3-8fef-5e76-8488-b8ee7fb3cf24',
    '39fd1a91-60ab-5507-9908-bc9edff41d56',
    'b86f7448-58c7-56dd-b1f5-0fba0aa47419',
    '6ba8f990-6d4c-577e-9e2e-d3ecd82ce494',
    '28e418ed-c7b6-5187-a48a-24fa6528cf9b',
    '6648f60f-a7b5-547a-94f2-fdfd18c4199b',
    'a89baba6-9d4c-5343-9beb-e159ee6d542b',
    '72d62d22-4fa0-5f10-b011-36180f2d367a',
    '16b82074-148f-5626-aa64-83b834ddf84e'
);

-- Re-assign 3 candidates to P.124a
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.124a' LIMIT 1)
WHERE "candidate_id" IN (
    '62adc2c5-dd8b-5f34-9db0-fdc1ea0aeede',
    '048ff07f-b228-57a2-840f-1f1aff917f61',
    '0615e53c-768d-5a96-a6dd-326665313084'
);

-- Re-assign 1 candidates to P.124b
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.124b' LIMIT 1)
WHERE "candidate_id" IN (
    'c3185ca4-ba1d-5b51-8437-b0f7a644843d'
);

-- Re-assign 2 candidates to P.127-20
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.127-20' LIMIT 1)
WHERE "candidate_id" IN (
    'b0b3ef60-6526-5c05-865e-2c59ed6e5406',
    'ff226c96-cfb4-5684-9d6e-9436096fbd3e'
);

-- Re-assign 4 candidates to P.127-50
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.127-50' LIMIT 1)
WHERE "candidate_id" IN (
    '40488262-81e9-5576-b3b9-1c87de5ae2da',
    'eef6efa9-321e-5cd0-ad36-19403dd266fb',
    'c9abd5da-1f8c-5015-b2cf-f2d6af793922',
    '76dce52d-785d-5d6b-89cf-75bb7f6aa55a'
);

-- Re-assign 2 candidates to P.127-60
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.127-60' LIMIT 1)
WHERE "candidate_id" IN (
    '3a224850-ebdd-55a4-9593-0de441a8766e',
    '8a784ff9-412d-50ed-9cef-f2c08282ce4f'
);

-- Re-assign 2 candidates to P.127-70
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.127-70' LIMIT 1)
WHERE "candidate_id" IN (
    '6f3c5c2f-8826-5c04-9f91-9eea86b6c9d3',
    '633a997d-7c00-5a6b-8a7f-6955ce76eee4'
);

-- Re-assign 1 candidates to P.127-80
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.127-80' LIMIT 1)
WHERE "candidate_id" IN (
    '1ab89a24-dec4-5a2c-b0a5-10d75bad91ac'
);

-- Re-assign 21 candidates to P.130
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.130' LIMIT 1)
WHERE "candidate_id" IN (
    '08bb6b1e-1404-536c-91bd-89381f25b7f1',
    '7b96af48-e820-50f8-86e5-f0519f59d1f8',
    '33d3e108-8681-520c-89c5-9520bfef2ef5',
    '3ffe7362-12f0-5c39-ab5a-02e907d75a08',
    '37a60266-24ef-5984-9436-15ac45b44ac7',
    '1bf717b6-5b5f-5949-a2a2-99885a2fd2dc',
    'a7608af9-2bf0-5f37-afc7-fd4c4f446369',
    'ee1e0ae5-f4d0-5e83-aaa4-dab03672b8d1',
    '32d2b875-b63a-5bf6-a41f-2cc434639652',
    'fcfa6c64-4df5-5ae0-a44d-013e2a4d1c5c',
    'af20fb0c-2fbe-59e2-bd0b-2d3b61cec427',
    '67d70adb-421a-56c9-ab21-fb7a094f7f92',
    'a3139201-b14d-5855-aafb-26614c6976ef',
    '40673081-e506-5e30-a53f-b8ef8d2ae2f5',
    '60aee17d-9523-562b-b23a-fb1af119f26f',
    'b122f06a-025f-5dcf-adac-1cac6bc8b1c7',
    'ce90b574-a118-5235-9730-44671db9accb',
    '3d8f3b74-8e76-58d7-ab24-edc1a4bf6e03',
    'c96d7776-dcbf-5ff3-885b-8119240b9445',
    'd166ba3f-fd23-55f9-bb95-669a81584387',
    '9b3dc448-f475-5151-8d76-63c44171664c'
);

-- Re-assign 24 candidates to P.131a
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.131a' LIMIT 1)
WHERE "candidate_id" IN (
    'f8ecc47d-e366-5801-845b-ebd267bf094c',
    '299d5bbe-4290-5a3e-9699-065e432a8504',
    '5324e934-b727-5f6c-b942-5e961590eec2',
    '5d550936-3e9e-5bfc-918d-7b60598877f1',
    '3e01f280-4fdd-5ceb-9251-36b937707273',
    '439b2820-c1d1-5e3f-b2aa-2a8adbe186c7',
    'df69b6a7-3422-5699-b5b7-e6a0951cb13a',
    '5ac2f01e-06b0-523a-9cc3-c33c5cb1552c',
    '86bb0e59-758d-57de-acae-43f6b81d1206',
    '56e985dd-22ec-5a5c-aae5-004554ec702e',
    '0226fb8f-d581-52a4-9c98-feeb49d64c55',
    '80cd1aa7-0c6c-5372-bd24-7ffe241cce58',
    '28b2d58d-a3bc-5ff1-9055-2ede6e069020',
    'd337e37e-fec7-514f-b561-5df731da6d7a',
    '6fe890ac-979e-5f9e-91c0-1b7ecff01599',
    'cfe907bf-4576-515d-8802-14d3b16223b4',
    '84389327-3cad-541e-ba99-64164be57fb1',
    '8e5fde9f-a46b-59b9-a60f-8c6aa67e9264',
    '5f41bd79-66bd-5a42-a303-c6a34e148b1a',
    '243cd47b-528c-5415-b2ec-ba8cc7099625',
    '1f8c0c59-cd47-56c3-b50c-ab793249525e',
    'ef40f198-e074-568f-bf6d-b68ace48d8e6',
    'c82bf5f1-80e4-55a0-80f4-d31aa22373ac',
    'b1ad0d01-7e26-5a8f-978c-3441a995acda'
);

-- Re-assign 1 candidates to P.131c
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'P.131c' LIMIT 1)
WHERE "candidate_id" IN (
    'aecfda93-17ea-5d17-9576-8a2f630b0a73'
);

-- Re-assign 1 candidates to R.301c
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'R.301c' LIMIT 1)
WHERE "candidate_id" IN (
    'a458721f-f0b1-569a-b7ee-3e899ab495c5'
);

-- Re-assign 14 candidates to R.302b
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'R.302b' LIMIT 1)
WHERE "candidate_id" IN (
    '5eff7f35-6e29-5e9b-a2fa-d697d1795e57',
    '1ed07bba-0730-5f65-a4de-25d794b1da06',
    '77643aca-b9fe-5414-b86a-c8930efba177',
    '740d48ff-2a0e-587e-b8a2-b630f87b8648',
    '6b445d52-9f1a-5af2-9760-d177337d5237',
    'e0ea3c45-415e-50d0-b7ba-09482de830ef',
    '08333388-07a2-515d-870a-dfe2cf27da4b',
    'f5031863-f03d-53ac-bd05-03cd7c0db5a0',
    '02da14f2-6429-5b14-be4e-6240b0deb032',
    '18b83a9d-ca6a-5203-81fd-ced84306b1e8',
    '62e53295-48e1-5eb4-aedf-5bd8a7521489',
    '5dea9276-fc48-5871-8723-1262ee9378b0',
    '2f044796-3883-551b-82a0-3f28a30e1138',
    '757cefc4-57f7-5148-aece-e71e5f39caf3'
);

-- Re-assign 1 candidates to W.201a
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'W.201a' LIMIT 1)
WHERE "candidate_id" IN (
    '6721a9af-1330-5c94-b86a-3a3a9dcd2e61'
);

-- Re-assign 1 candidates to W.202a
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'W.202a' LIMIT 1)
WHERE "candidate_id" IN (
    '6016625c-34d4-5a40-a1fe-6996a5a03c74'
);

-- Re-assign 5 candidates to W.203b
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'W.203b' LIMIT 1)
WHERE "candidate_id" IN (
    '857f45e7-3393-519d-a9e9-f020504d4273',
    '96a21282-5793-5356-a4e7-b056e27a5441',
    '86fac52e-d015-56fa-90c6-5b376c6c50f2',
    '2144162e-49ce-56e6-9424-e89cb22947b8',
    '2d6798ae-80e9-5608-93c8-1e89893fa9ad'
);

-- Re-assign 1 candidates to W.205a
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'W.205a' LIMIT 1)
WHERE "candidate_id" IN (
    '8bc73e58-3c13-59fd-a3ea-675a64bc1bbf'
);

-- Re-assign 3 candidates to W.207a
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'W.207a' LIMIT 1)
WHERE "candidate_id" IN (
    '220d3054-7936-596e-a731-64a0aae9f24c',
    'fbd41b39-028e-58fb-b3d9-928865009a88',
    'f13124d4-a7ce-5007-beb5-5ed078ea1288'
);

-- Re-assign 1 candidates to W.208
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'W.208' LIMIT 1)
WHERE "candidate_id" IN (
    '9a9f1cf7-111d-5525-aa0c-4e56c435f3bb'
);

-- Re-assign 1 candidates to W.221b
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'W.221b' LIMIT 1)
WHERE "candidate_id" IN (
    '26574f36-1aa9-5acc-bcf9-174a8bb67469'
);

-- Re-assign 3 candidates to W.224
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'W.224' LIMIT 1)
WHERE "candidate_id" IN (
    '15f524ae-034a-59c8-968f-2cc1af1debb4',
    'b7c19571-6314-589a-920f-4a942742b36f',
    '141c93e7-ba5e-5350-866c-3d0c0ae7c94c'
);

-- Re-assign 1 candidates to W.225
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'W.225' LIMIT 1)
WHERE "candidate_id" IN (
    '830aae8b-528e-5a55-a948-141ec8c710a3'
);

-- Re-assign 1 candidates to W.227
UPDATE "verified_traffic_signs"
SET "sign_type_id" = (SELECT id FROM "traffic_sign_types" WHERE "sign_code" = 'W.227' LIMIT 1)
WHERE "candidate_id" IN (
    '422bc9cd-1455-5421-a18d-b1324f12c0d9'
);

COMMIT;